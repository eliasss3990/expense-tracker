import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { chmod, mkdir, mkdtemp, open, readdir, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColaDeCorreos, ColaLlena, CorreoIlegible, CorreoMuyGrande, type Sobre } from "../../src/cola/colaDeCorreos.js";

const SOBRE: Sobre = { de: "banco@ejemplo.test", para: "alias@gastos.test", ip: "203.0.113.7", recibido: 1_800_000_000_000 };
const LIMITES = { maxCorreos: 3, maxBytes: 4096, maxBytesPorCorreo: 1024 };
const ID = "001800000000000-00000000-0000-0000-0000-000000000000.correo";

describe("ColaDeCorreos", () => {
  let carpeta: string;
  let cola: ColaDeCorreos;
  beforeEach(async () => {
    carpeta = await mkdtemp(join(tmpdir(), "cola-"));
    cola = new ColaDeCorreos(carpeta, LIMITES);
    await cola.preparar();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(carpeta, { recursive: true, force: true });
  });

  it("devuelve exactamente los bytes que guardó", async () => {
    const contenido = Buffer.from([0, 10, 13, 10, 255, 46, 13, 10]);
    const id = await cola.guardar(SOBRE, contenido);
    const leido = await cola.leer(id);
    expect(leido.sobre).toEqual(SOBRE);
    expect(leido.contenido.equals(contenido)).toBe(true);
  });

  it("lista del más viejo al más nuevo", async () => {
    const amplia = new ColaDeCorreos(carpeta, { ...LIMITES, maxCorreos: 100, maxBytes: 100_000 });
    const momentos = [17, 3, 999, 1, 250, 42, 8, 1000, 5, 77, 12, 600, 2, 33, 90];
    const ids = new Map<number, string>();
    for (const recibido of momentos) ids.set(recibido, await amplia.guardar({ ...SOBRE, recibido }, Buffer.from("x")));
    expect(await amplia.listar()).toEqual([...momentos].sort((x, y) => x - y).map((m) => ids.get(m)));
  });

  it("borra, y borrar dos veces no falla", async () => {
    const id = await cola.guardar(SOBRE, Buffer.from("x"));
    await cola.borrar(id);
    await cola.borrar(id);
    expect(await cola.listar()).toEqual([]);
  });

  it("rechaza un correo más grande que el tope, sin dejar rastro", async () => {
    await expect(cola.guardar(SOBRE, Buffer.alloc(1025))).rejects.toThrow(CorreoMuyGrande);
    await expect(cola.guardar({ ...SOBRE, de: "a".repeat(5000) }, Buffer.from("x"))).rejects.toThrow(CorreoMuyGrande);
    expect(await readdir(carpeta)).toEqual([]);
  });

  it("no pasa del tope de cantidad, tampoco con escrituras simultáneas", async () => {
    const resultados = await Promise.allSettled(Array.from({ length: 10 }, () => cola.guardar(SOBRE, Buffer.from("x"))));
    expect((await cola.listar()).length).toBe(3);
    expect(resultados.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof ColaLlena)).toBe(true);
  });

  it("acepta otra vez cuando se hace lugar", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await cola.guardar(SOBRE, Buffer.from("x")));
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(ColaLlena);
    await cola.borrar(ids[0]!);
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).resolves.toMatch(/\.correo$/);
  });

  it("no pasa del tope de bytes", async () => {
    const chica = new ColaDeCorreos(carpeta, { maxCorreos: 100, maxBytes: 1500, maxBytesPorCorreo: 1024 });
    await chica.guardar(SOBRE, Buffer.alloc(1000));
    await expect(chica.guardar(SOBRE, Buffer.alloc(1000))).rejects.toThrow(ColaLlena);
  });

  it("lo apartado sigue contando para el tope y no se vuelve a listar", async () => {
    const id = await cola.guardar(SOBRE, Buffer.from("x"));
    await cola.apartar(id);
    expect(await cola.listar()).toEqual([]);
    expect(await readdir(join(carpeta, "ilegibles"))).toEqual([id]);
    await cola.guardar(SOBRE, Buffer.from("x"));
    await cola.guardar(SOBRE, Buffer.from("x"));
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(ColaLlena);
  });

  it("no lista temporales ni archivos ajenos, y preparar limpia los temporales", async () => {
    await writeFile(join(carpeta, ".tmp-cortado"), "a medias");
    await writeFile(join(carpeta, "otra-cosa.txt"), "x");
    expect(await cola.listar()).toEqual([]);
    await cola.preparar();
    expect(await readdir(carpeta)).toEqual(["otra-cosa.txt"]);
  });

  it.each(["../secreto", "/etc/passwd", "x.correo", `../${ID}`])("no acepta el nombre %j", async (id) => {
    await expect(cola.leer(id)).rejects.toThrow(CorreoIlegible);
    await expect(cola.borrar(id)).rejects.toThrow(CorreoIlegible);
    await expect(cola.apartar(id)).rejects.toThrow(CorreoIlegible);
  });

  it("no sigue un enlace simbólico a un archivo de afuera", async () => {
    const secreto = join(carpeta, "secreto");
    await writeFile(secreto, `${JSON.stringify(SOBRE)}\nclave`);
    await symlink(secreto, join(carpeta, ID));
    await expect(cola.leer(ID)).rejects.toThrow(CorreoIlegible);
  });

  it("no se queda esperando si el archivo es una tubería", async () => {
    execFileSync("mkfifo", [join(carpeta, ID)]);
    await expect(cola.leer(ID)).rejects.toThrow(CorreoIlegible);
  }, 2000);

  it("rechaza una carpeta con nombre de correo", async () => {
    await mkdir(join(carpeta, ID));
    await expect(cola.leer(ID)).rejects.toThrow(CorreoIlegible);
  });

  it.each([
    ["sin salto de línea", "{}"],
    ["sin JSON", "hola\nx"],
    ["sin datos", "{}\nx"],
    ["sobre nulo", "null\nx"],
    ["fecha que no es número", '{"de":"a","para":"b","ip":"c","recibido":"hoy"}\nx'],
  ])("trata como ilegible un archivo %s", async (_caso, texto) => {
    await writeFile(join(carpeta, ID), texto);
    await expect(cola.leer(ID)).rejects.toThrow(CorreoIlegible);
  });

  it("no lee un archivo más grande que el tope fijo", async () => {
    await writeFile(join(carpeta, ID), Buffer.alloc(30 * 1024 * 1024 + 4096 + 1));
    await expect(cola.leer(ID)).rejects.toThrow(/más grande/);
  });

  /** El prototipo de los archivos abiertos, para observar lo que se les hace. */
  async function archivos(): Promise<FileHandle> {
    const archivo = await open(carpeta, "r");
    const prototipo = Object.getPrototypeOf(archivo) as FileHandle;
    await archivo.close();
    return prototipo;
  }

  it("mientras se escribe, un lector no ve el correo", async () => {
    const prototipo = await archivos();
    const original = prototipo.writeFile;
    const vistos: string[][] = [];
    vi.spyOn(prototipo, "writeFile").mockImplementation(async function (this: FileHandle, ...args: Parameters<FileHandle["writeFile"]>) {
      await original.apply(this, args);
      vistos.push(await cola.listar());
    });
    await cola.guardar(SOBRE, Buffer.from("x"));
    expect(vistos.length).toBeGreaterThan(0);
    expect(vistos.every((v) => v.length === 0)).toBe(true);
    expect((await cola.listar()).length).toBe(1);
  });

  it("fuerza a disco el archivo y la carpeta antes de dar el correo por guardado", async () => {
    const prototipo = await archivos();
    const original = prototipo.sync;
    const forzados: string[] = [];
    vi.spyOn(prototipo, "sync").mockImplementation(async function (this: FileHandle) {
      forzados.push((await this.stat()).isDirectory() ? "carpeta" : "archivo");
      await original.apply(this);
    });
    await cola.guardar(SOBRE, Buffer.from("x"));
    expect(forzados).toEqual(["archivo", "carpeta"]);
  });

  it("si la escritura falla no queda nada", async () => {
    const prototipo = await archivos();
    vi.spyOn(prototipo, "sync").mockRejectedValue(Object.assign(new Error("no space left"), { code: "ENOSPC" }));
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(/no space/);
    expect(await readdir(carpeta)).toEqual([]);
  });

  it("los topes son exactos con muchas escrituras escalonadas", async () => {
    const amplia = new ColaDeCorreos(carpeta, { maxCorreos: 60, maxBytes: 10_000_000, maxBytesPorCorreo: 1024 });
    const pedidos: Promise<unknown>[] = [];
    for (let i = 0; i < 120; i++) {
      pedidos.push(amplia.guardar(SOBRE, Buffer.from("x")).catch(() => {}));
      if (i % 3 === 0) await new Promise((listo) => setImmediate(listo));
    }
    await Promise.all(pedidos);
    expect((await amplia.listar()).length).toBe(60);
  });

  it("un correo grande que no entra no le quita el lugar a uno chico", async () => {
    const justa = new ColaDeCorreos(carpeta, { maxCorreos: 10, maxBytes: 600, maxBytesPorCorreo: 1024 });
    const grande = justa.guardar(SOBRE, Buffer.alloc(900)).catch((e: Error) => e.name);
    const chico = justa.guardar(SOBRE, Buffer.from("x"));
    expect(await grande).toBe("ColaLlena");
    await expect(chico).resolves.toMatch(/correo$/);
  });

  it("después de una escritura fallida la cola sigue funcionando", async () => {
    await expect(cola.guardar({ ...SOBRE, recibido: 1 }, Buffer.alloc(1025))).rejects.toThrow();
    const prototipo = await archivos();
    vi.spyOn(prototipo, "sync").mockRejectedValueOnce(new Error("falla pasajera"));
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(/pasajera/);
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).resolves.toMatch(/correo$/);
  });

  it("si falla el forzado de la carpeta, el correo no queda en la cola", async () => {
    const prototipo = await archivos();
    const original = prototipo.sync;
    vi.spyOn(prototipo, "sync").mockImplementation(async function (this: FileHandle) {
      if ((await this.stat()).isDirectory()) throw Object.assign(new Error("fallo de disco"), { code: "EIO" });
      await original.apply(this);
    });
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(/disco/);
    expect(await readdir(carpeta)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("si no puede saber cuánto ocupa, no acepta", async () => {
    await mkdir(join(carpeta, "ilegibles"));
    await chmod(join(carpeta, "ilegibles"), 0o000);
    await expect(cola.guardar(SOBRE, Buffer.from("x"))).rejects.toThrow(/EACCES/);
    await chmod(join(carpeta, "ilegibles"), 0o700);
  });

  it.skipIf(process.getuid?.() === 0)("la falta de permiso no aparta el correo: es una falla de funcionamiento", async () => {
    await writeFile(join(carpeta, ID), "x", { mode: 0o000 });
    const error = await cola.leer(ID).catch((e: Error & { code?: string }) => e);
    expect(error).not.toBeInstanceOf(CorreoIlegible);
    expect((error as { code?: string }).code).toBe("EACCES");
  });

  it("trata como ilegible un socket", async () => {
    const servidor = createServer();
    await new Promise<void>((listo) => servidor.listen(join(carpeta, ID), listo));
    await expect(cola.leer(ID)).rejects.toThrow(CorreoIlegible);
    await new Promise((listo) => servidor.close(listo));
  });

  it.each(["enlace", "archivo"])("apartar no se deja desviar si «ilegibles» es un %s", async (tipo) => {
    const afuera = await mkdtemp(join(tmpdir(), "afuera-"));
    const trampa = join(carpeta, "ilegibles");
    if (tipo === "enlace") await symlink(afuera, trampa);
    else await writeFile(trampa, "x");
    const id = await cola.guardar(SOBRE, Buffer.from("x"));
    await cola.apartar(id);
    expect(await readdir(afuera)).toEqual([]);
    expect(await readdir(trampa)).toEqual([id]);
    expect(await cola.listar()).toEqual([]);
    await rm(afuera, { recursive: true, force: true });
  });

  it("no guarda más que el tope aunque el archivo crezca mientras se lee", async () => {
    await writeFile(join(carpeta, ID), "x");
    const prototipo = await archivos();
    let entregados = 0;
    // un archivo que nunca termina
    vi.spyOn(prototipo, "read").mockImplementation((async (destino: Buffer, desde: number, cuantos: number) => {
      entregados += cuantos;
      destino.fill(7, desde, desde + cuantos);
      return { bytesRead: cuantos, buffer: destino };
    }) as never);
    await expect(cola.leer(ID)).rejects.toThrow(/más grande/);
    expect(entregados).toBeLessThanOrEqual(30 * 1024 * 1024 + 4096 + 1);
  });

  it("lee un correo ya aceptado aunque el tope del receptor haya bajado", async () => {
    const id = await cola.guardar(SOBRE, Buffer.alloc(1000, 1));
    const estricta = new ColaDeCorreos(carpeta, { ...LIMITES, maxBytesPorCorreo: 10 });
    expect((await estricta.leer(id)).contenido.length).toBe(1000);
  });

  it("no admite configurar un tope mayor que el que se puede leer", () => {
    expect(() => new ColaDeCorreos(carpeta, { ...LIMITES, maxBytesPorCorreo: 31 * 1024 * 1024 })).toThrow(RangeError);
  });

  it.each([1.5, -1, Number.NaN, 1e15])("no acepta el momento de llegada %j", async (recibido) => {
    await expect(cola.guardar({ ...SOBRE, recibido }, Buffer.from("x"))).rejects.toThrow(TypeError);
    expect(await readdir(carpeta)).toEqual([]);
  });

  it("fuerza a disco cada nivel nuevo, y el padre en cada arranque", async () => {
    const prototipo = await archivos();
    const forzar = vi.spyOn(prototipo, "sync");
    const nueva = new ColaDeCorreos(join(carpeta, "correo", "cola"), LIMITES);
    await nueva.preparar();
    expect(forzar).toHaveBeenCalledTimes(2);
    await nueva.preparar();
    expect(forzar).toHaveBeenCalledTimes(3);
  });

  it("preparar no se traba con una carpeta con nombre de temporal", async () => {
    await mkdir(join(carpeta, ".tmp-raro"));
    await writeFile(join(carpeta, ".tmp-raro", "x"), "x");
    await cola.preparar();
    expect(await readdir(carpeta)).toEqual([]);
  });

  it("listar una cola que todavía no existe da una lista vacía", async () => {
    expect(await new ColaDeCorreos(join(carpeta, "nada"), LIMITES).listar()).toEqual([]);
  });

  it("apartar algo que ya no está no falla", async () => {
    await expect(cola.apartar(ID)).resolves.toBeUndefined();
  });

  it("apartar no se traba si ya hay una carpeta con ese nombre entre los apartados", async () => {
    await mkdir(join(carpeta, "ilegibles", ID), { recursive: true });
    await writeFile(join(carpeta, ID), "basura");
    await cola.apartar(ID);
    expect(await cola.listar()).toEqual([]);
    expect((await readdir(join(carpeta, "ilegibles"))).length).toBe(2);
  });
});
