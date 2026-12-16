import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Alias } from "../../src/receptor/alias.js";

describe("Alias", () => {
  let carpeta: string;
  beforeEach(async () => {
    carpeta = await mkdtemp(join(tmpdir(), "alias-"));
  });
  afterEach(async () => {
    await rm(carpeta, { recursive: true, force: true });
  });

  it("no distingue mayúsculas ni en la lista ni en lo que se consulta, y admite fines de línea de Windows", async () => {
    await writeFile(join(carpeta, "alias"), "  Uno@Gastos.TEST \r\n\r\n#dos@gastos.test\r\n");
    const alias = new Alias(join(carpeta, "alias"));
    expect(await alias.existe("UNO@gastos.test")).toBe(true);
    expect(await alias.existe("dos@gastos.test")).toBe(false);
    expect(await alias.existe("#dos@gastos.test")).toBe(false);
  });

  it("una lista sin salto al final puede estar a medias: no se da por buena", async () => {
    await writeFile(join(carpeta, "alias"), "uno@gastos.test\ndos@gas");
    await expect(new Alias(join(carpeta, "alias")).existe("uno@gastos.test")).rejects.toThrow(/INCOMPLETA/);
  });

  // /dev/null recorre el mismo camino que /dev/zero sin riesgo de agotar la memoria si esto se rompe
  it.each([
    ["un dispositivo", (ruta: string) => symlink("/dev/null", ruta), /NO_ES_UN_ARCHIVO/],
    ["una tubería", async (ruta: string) => void execFileSync("mkfifo", [ruta]), /NO_ES_UN_ARCHIVO/],
    ["una carpeta", (ruta: string) => mkdir(ruta).then(() => undefined), /NO_ES_UN_ARCHIVO|EISDIR/],
    ["un archivo enorme", (ruta: string) => writeFile(ruta, "x@y.test\n".repeat(200_000)), /DEMASIADO_GRANDE/],
  ])("no lee una lista que es %s", async (_caso, preparar, esperado) => {
    const ruta = join(carpeta, "alias");
    await preparar(ruta);
    await expect(new Alias(ruta).existe("x@y.test")).rejects.toThrow(esperado);
  }, 3000);

  it("sigue un enlace que apunta a un archivo común", async () => {
    await writeFile(join(carpeta, "real"), "uno@gastos.test\n");
    await symlink(join(carpeta, "real"), join(carpeta, "alias"));
    expect(await new Alias(join(carpeta, "alias")).existe("uno@gastos.test")).toBe(true);
  });
});
