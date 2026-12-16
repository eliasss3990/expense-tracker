import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verificarCarpetaDeDatos } from "../../src/almacen/carpetaDeDatos.js";

describe("verificarCarpetaDeDatos", () => {
  let carpeta: string;
  beforeEach(async () => {
    carpeta = await mkdtemp(join(tmpdir(), "gastos-"));
  });
  afterEach(async () => {
    await chmod(carpeta, 0o700);
    await rm(carpeta, { recursive: true, force: true });
  });

  it("acepta una carpeta donde se puede escribir", async () => {
    await expect(verificarCarpetaDeDatos(carpeta)).resolves.toBeUndefined();
  });

  it("rechaza una carpeta que no existe", async () => {
    await expect(verificarCarpetaDeDatos(join(carpeta, "nada"))).rejects.toThrow(/no existe/);
  });

  it("rechaza un archivo", async () => {
    const archivo = join(carpeta, "archivo");
    await writeFile(archivo, "x");
    await expect(verificarCarpetaDeDatos(archivo)).rejects.toThrow(/no es una carpeta/);
  });

  it.skipIf(process.getuid?.() === 0)("rechaza una carpeta sin permiso de escritura", async () => {
    await chmod(carpeta, 0o500);
    await expect(verificarCarpetaDeDatos(carpeta)).rejects.toThrow(/no se puede escribir/);
  });

  it.skipIf(process.getuid?.() === 0)("rechaza una carpeta donde se puede escribir pero no entrar", async () => {
    await chmod(carpeta, 0o200);
    await expect(verificarCarpetaDeDatos(carpeta)).rejects.toThrow(/no se puede escribir/);
  });

  it("no dice que no existe cuando el problema es otro", async () => {
    const archivo = join(carpeta, "archivo");
    await writeFile(archivo, "x");
    await expect(verificarCarpetaDeDatos(join(archivo, "dentro"))).rejects.toThrow(/no se puede leer DATA_DIR \(ENOTDIR\)/);
  });
});
