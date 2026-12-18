import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ejecutar, UsoIncorrecto, type Entorno } from "../../src/admin/comandos.js";
import { abrirBase } from "../../src/buzon/base.js";
import { ListaDeAliasVacia } from "../../src/usuarios/archivoDeAlias.js";
import { DatoInvalido, NoExiste, Usuarios } from "../../src/usuarios/usuarios.js";

describe("comandos de administración", () => {
  let carpeta: string;
  let db: ReturnType<typeof abrirBase>;
  let entorno: Entorno;

  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "adm-"));
    db = abrirBase(join(carpeta, "base.db"));
    entorno = { usuarios: new Usuarios(db, new Set(["familiar"])), dominio: "mail.ejemplo.example", rutaDeLaLista: join(carpeta, "alias.txt") };
  });
  afterEach(() => {
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });

  const alta = () => ejecutar(["usuario", "alta", "--correo", "e@ejemplo.example", "--nombre", "Elías Gómez", "--zona", "America/Asuncion", "--terminaciones", "1234, 5678", "--cuenta", "Banco Uno:9999"], entorno);

  it("el alta da la casilla y el token una sola vez, y deja la casilla en la lista del receptor", () => {
    const salida = alta();
    const [usuario] = entorno.usuarios.listar();
    expect(usuario).toMatchObject({ nombre: "Elías Gómez", terminaciones: ["1234", "5678"], cuentasPropias: [{ entidad: "Banco Uno", terminacion: "9999" }] });
    expect(salida).toContain(`${usuario?.alias}@mail.ejemplo.example`);
    const token = /Token de la app \(se muestra una sola vez\): (\S+)/.exec(salida)?.[1] as string;
    expect(entorno.usuarios.autenticar(token)).toEqual(usuario);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8")).toBe(`${usuario?.alias}@mail.ejemplo.example\n`);
    // ni el listado ni nada más vuelve a mostrar el token
    expect(ejecutar(["usuario", "listar"], entorno)).not.toContain(token);
  });

  it("un alta con datos malos no deja usuario ni toca la lista", () => {
    expect(() => ejecutar(["usuario", "alta", "--correo", "malo", "--nombre", "x", "--zona", "America/Asuncion"], entorno)).toThrow(DatoInvalido);
    expect(() => ejecutar(["usuario", "alta", "--correo", "a@b.example", "--nombre", "x", "--zona", "America/Asuncion", "--cuenta", "sin-dos-puntos"], entorno)).toThrow(DatoInvalido);
    expect(entorno.usuarios.listar()).toEqual([]);
  });

  it("rotar el token da uno nuevo y deja sin efecto el anterior", () => {
    const viejo = /: (\S+)$/.exec(alta())?.[1] as string;
    const [usuario] = entorno.usuarios.listar();
    const nuevo = /: (\S+)$/.exec(ejecutar(["usuario", "token", usuario?.id as string], entorno))?.[1] as string;
    expect(entorno.usuarios.autenticar(viejo)).toBeUndefined();
    expect(entorno.usuarios.autenticar(nuevo)).toEqual(usuario);
  });

  it("las fuentes nacen en observación y se pasan a automático solo con plantilla", () => {
    alta();
    const id = entorno.usuarios.listar()[0]?.id as string;
    expect(ejecutar(["fuente", "alta", id, "avisos@banco.example"], entorno)).toContain("observación");
    expect(() => ejecutar(["fuente", "modo", id, "avisos@banco.example", "automatico"], entorno)).toThrow(DatoInvalido);
    ejecutar(["fuente", "plantilla", id, "avisos@banco.example", "familiar"], entorno);
    expect(ejecutar(["fuente", "modo", id, "avisos@banco.example", "automatico"], entorno)).toContain("automatico");
    expect(ejecutar(["fuente", "listar", id], entorno)).toBe("avisos@banco.example  automatico  familiar");
    expect(() => ejecutar(["fuente", "modo", id, "avisos@banco.example", "rarisimo"], entorno)).toThrow(UsoIncorrecto);
  });

  it("alias escribir reescribe la lista", () => {
    alta();
    rmSync(entorno.rutaDeLaLista);
    ejecutar(["alias", "escribir"], entorno);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it.each([
    [[]],
    [["usuario"]],
    [["usuario", "borrar"]],
    [["usuario", "alta", "--correo"]],
    [["usuario", "alta", "--correo", "a", "--correo", "b", "--nombre", "x", "--zona", "UTC"]],
    [["usuario", "token"]],
    [["fuente", "alta", "solo-un-valor"]],
  ])("un uso incorrecto %j muestra cómo usarlo", (args) => {
    expect(() => ejecutar(args, entorno)).toThrow(UsoIncorrecto);
  });

  it("sin usuarios ni fuentes lo dice", () => {
    expect(ejecutar(["usuario", "listar"], entorno)).toBe("No hay usuarios.");
    alta();
    expect(ejecutar(["fuente", "listar", entorno.usuarios.listar()[0]?.id as string], entorno)).toBe("No hay fuentes.");
  });

  it("si no se puede escribir la lista, el alta no deja un usuario a medias", () => {
    entorno = { ...entorno, rutaDeLaLista: join(carpeta, "no-existe", "alias.txt") };
    expect(() => alta()).toThrow();
    expect(entorno.usuarios.listar()).toEqual([]);
    entorno = { ...entorno, rutaDeLaLista: join(carpeta, "alias.txt") };
    expect(alta()).toContain("Token de la app");
  });

  it("una opción mal escrita o un valor de más no se pasan por alto", () => {
    const base = ["usuario", "alta", "--correo", "e@ejemplo.example", "--nombre", "E", "--zona", "UTC"];
    expect(() => ejecutar([...base, "--terminacion", "1234"], entorno)).toThrow(/terminacion/);
    expect(() => ejecutar([...base, "sobra"], entorno)).toThrow(UsoIncorrecto);
    expect(entorno.usuarios.listar()).toEqual([]);
    ejecutar(base, entorno);
    const id = entorno.usuarios.listar()[0]?.id as string;
    expect(() => ejecutar(["fuente", "alta", id, "a@banco.example", "--plantila", "familiar"], entorno)).toThrow(/plantila/);
    expect(() => ejecutar(["fuente", "listar", id, "otro"], entorno)).toThrow(UsoIncorrecto);
    expect(entorno.usuarios.fuentes(id)).toEqual([]);
  });

  it("alias escribir sin usuarios dice por qué", () => {
    expect(() => ejecutar(["alias", "escribir"], entorno)).toThrow(ListaDeAliasVacia);
  });

  it("dos altas seguidas dejan las dos casillas en la lista", () => {
    alta();
    ejecutar(["usuario", "alta", "--correo", "otro@ejemplo.example", "--nombre", "O", "--zona", "UTC"], entorno);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("un dominio mal escrito no genera una lista que el receptor no reconocería", () => {
    for (const dominio of ["", "@mail.ejemplo.example", "mail.ejemplo.example.", "sin-punto", "mail ejemplo.example", "mail.ejemplo.example\nx.y"]) {
      expect(() => ejecutar(["usuario", "alta", "--correo", "e@ejemplo.example", "--nombre", "E", "--zona", "UTC"], { ...entorno, dominio })).toThrow(DatoInvalido);
    }
    expect(entorno.usuarios.listar()).toEqual([]);
    expect(existsSync(entorno.rutaDeLaLista)).toBe(false);
  });

  it("no pisa una lista que tiene casillas que esta base no conoce, salvo con --forzar", () => {
    writeFileSync(entorno.rutaDeLaLista, "casilla-de-otra-base@mail.ejemplo.example\n");
    expect(() => alta()).toThrow(/forzar/);
    expect(entorno.usuarios.listar()).toEqual([]);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8")).toBe("casilla-de-otra-base@mail.ejemplo.example\n");
    expect(() => ejecutar(["alias", "escribir"], entorno)).toThrow(/forzar|casillas/);
    ejecutar(["usuario", "alta", "--correo", "e@ejemplo.example", "--nombre", "E", "--zona", "UTC", "--forzar", "si"], entorno);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8")).not.toContain("otra-base");
  });

  it("si el alta falla al escribir, la lista queda igual que la base", () => {
    alta();
    const antes = readFileSync(entorno.rutaDeLaLista, "utf8");
    const roto = { ...entorno, usuarios: Object.assign(Object.create(entorno.usuarios) as Usuarios, { transaccion: () => { throw new Error("se cayó al confirmar"); } }) };
    expect(() => ejecutar(["usuario", "alta", "--correo", "z@ejemplo.example", "--nombre", "Z", "--zona", "UTC"], roto)).toThrow(/confirmar/);
    expect(readFileSync(entorno.rutaDeLaLista, "utf8")).toBe(antes);
  });

  it("el listado no muestra las casillas; hay un comando aparte para verla", () => {
    const [usuario] = (alta(), entorno.usuarios.listar());
    expect(ejecutar(["usuario", "listar"], entorno)).not.toContain(usuario?.alias as string);
    expect(ejecutar(["usuario", "alias", usuario?.id as string], entorno)).toContain(`${usuario?.alias}@mail.ejemplo.example`);
  });

  it("la lista de fuentes de un usuario que no existe es un error, no «no hay»", () => {
    expect(() => ejecutar(["fuente", "listar", "no-existe"], entorno)).toThrow(NoExiste);
  });

  it("una cuenta propia sin nombre de entidad no sirve", () => {
    for (const cuenta of [" :1234", ":1234", "   :9999"]) {
      expect(() => ejecutar(["usuario", "alta", "--correo", "e@ejemplo.example", "--nombre", "E", "--zona", "UTC", "--cuenta", cuenta], entorno)).toThrow(DatoInvalido);
    }
  });
});
