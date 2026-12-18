import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abrirBase } from "../../src/buzon/base.js";
import { Buzon, type AvisoRecibido } from "../../src/buzon/buzon.js";
import { crearApi } from "../../src/http/api.js";
import { registrarRutasDeLaApp } from "../../src/http/rutasDeLaApp.js";
import { Cifrador } from "../../src/retenidos/cifrador.js";
import { Retenidos } from "../../src/retenidos/retenidos.js";
import { NoExiste, Usuarios } from "../../src/usuarios/usuarios.js";

const CLAVE = "una-clave-de-prueba-con-mas-de-32-caracteres";
const ALTA = { correo: "a@ejemplo.example", nombre: "A", terminaciones: [], zonaHoraria: "UTC" };
let contador = 0;
const aviso = (numero: string): AvisoRecibido => ({
  fuente: "banco@ejemplo.example",
  numero,
  huella: `h${++contador}`,
  aviso: { estado: "cargada", resolucion: "gasto", confiable: true, importe: 5000, moneda: "PYG", fecha: new Date("2026-03-10T12:00:00Z"), contraparte: "Tienda", detalle: "" },
  tipo: "compra",
  direccion: "sale",
  categoria: null,
  motivos: [],
  verificado: true,
});

describe("rutas de la app", () => {
  let carpeta: string;
  let db: ReturnType<typeof abrirBase>;
  let api: FastifyInstance;
  let buzon: Buzon;
  let retenidos: Retenidos;
  let usuarios: Usuarios;
  let token: string;
  let id: string;
  let log: string;
  let despertares: number;
  let detenida: boolean;
  let reloj: number;
  let pasadaRechaza: boolean;
  let pendientesDe: string[];

  beforeEach(async () => {
    carpeta = mkdtempSync(join(tmpdir(), "api-"));
    db = abrirBase(join(carpeta, "base.db"));
    buzon = new Buzon(db);
    retenidos = new Retenidos(db, new Cifrador(CLAVE));
    usuarios = new Usuarios(db, new Set());
    ({ token, usuario: { id } } = usuarios.alta(ALTA));
    log = "";
    despertares = 0;
    detenida = false;
    reloj = 1_000;
    pasadaRechaza = false;
    pendientesDe = [];
    api = crearApi("trace", new Writable({ write: (c, _e, cb) => ((log += String(c)), cb()) }));
    registrarRutasDeLaApp(api, {
      usuarios,
      buzon,
      retenidos,
      procesador: { get iaDetenida() { return detenida; }, despertar: () => void (despertares += 1), vuelta: async () => (pasadaRechaza ? Promise.reject(new Error("EIO")) : []) },
      pendientes: async (alias) => (pendientesDe.push(alias), 3),
      dominio: "mail.ejemplo.example",
      ahora: () => reloj,
    });
    await api.ready();
  });
  afterEach(async () => {
    await api.close();
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });

  const pedir = (method: "GET" | "POST", url: string, opciones: { token?: string | null; payload?: unknown; headers?: Record<string, string> } = {}) =>
    api.inject({ method, url, headers: { ...(opciones.token !== null && { authorization: `Bearer ${opciones.token ?? token}` }), ...(opciones.payload !== undefined && { "content-type": "application/json" }), ...opciones.headers }, ...(opciones.payload !== undefined && { payload: JSON.stringify(opciones.payload) }) });

  describe("credencial", () => {
    const rutas: ["GET" | "POST", string][] = [["GET", "/v1/estado"], ["GET", "/v1/movimientos"], ["POST", "/v1/confirmacion"], ["GET", "/v1/retenidos"], ["GET", "/v1/fuentes"], ["POST", "/v1/ia/reintentar"]];

    it.each(rutas)("%s %s sin credencial válida: 401 con el mismo mensaje", async (method, url) => {
      for (const t of [null, "", "x", `${token}x`, token.slice(1), "a".repeat(300)]) {
        const r = await pedir(method, url, { token: t });
        expect(r.statusCode).toBe(401);
        expect(r.json()).toEqual({ codigo: "credencial_invalida", mensaje: "la credencial falta, es incorrecta o ya no vale" });
      }
      for (const mal of ["Basic abc", `bearer ${token}`, `Bearer  ${token}`, token, `Bearer ${token} extra`]) {
        expect((await pedir(method, url, { token: null, headers: { authorization: mal } })).statusCode).toBe(401);
      }
    });

    it("el token en la dirección no sirve", async () => {
      expect((await pedir("GET", `/v1/estado?token=${token}`, { token: null })).statusCode).toBe(401);
    });

    it("rotar el token deja afuera al anterior en el acto", async () => {
      const nuevo = usuarios.rotarToken(id);
      expect((await pedir("GET", "/v1/estado")).statusCode).toBe(401);
      expect((await pedir("GET", "/v1/estado", { token: nuevo })).statusCode).toBe(200);
    });

    it("lo que no existe sigue dando 404 sin datos, y nada se guarda en caches intermedios", async () => {
      const r = await pedir("GET", "/v1/nada");
      expect(r.statusCode).toBe(404);
      expect((await pedir("GET", "/v1/estado")).headers["cache-control"]).toBe("no-store");
      expect((await pedir("GET", "/v1/estado", { token: "x" })).headers["cache-control"]).toBe("no-store");
    });

    it("el token nunca queda en el log", async () => {
      await pedir("GET", "/v1/estado");
      await pedir("GET", "/v1/estado", { token: `${token}x` });
      await pedir("POST", "/v1/confirmacion", { payload: { epoca: "e", hasta: 1 } });
      expect(log).not.toContain(token);
    });
  });

  it("estado: los pendientes se piden por la casilla del usuario, no en general", async () => {
    const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
    await pedir("GET", "/v1/estado", { token: otro.token });
    await pedir("GET", "/v1/estado");
    expect(pendientesDe).toEqual([otro.usuario.alias, usuarios.autenticar(token)?.alias]);
  });

  it("estado: la casilla con el dominio, si la IA está detenida y cuántos esperan", async () => {
    expect((await pedir("GET", "/v1/estado")).json()).toEqual({ alias: `${usuarios.autenticar(token)?.alias}@mail.ejemplo.example`, ia: { detenida: false }, cola: { pendientes: 3 } });
    detenida = true;
    expect((await pedir("GET", "/v1/estado")).json()).toMatchObject({ ia: { detenida: true } });
  });

  describe("movimientos y confirmación", () => {
    it("entrega lo suyo con su época, y solo desde donde se pide", async () => {
      buzon.guardar(id, aviso("A-1"));
      buzon.guardar(id, aviso("A-2"));
      const r = (await pedir("GET", "/v1/movimientos")).json();
      expect(r).toMatchObject({ hasta: 2, hay_mas: false, movimientos: [{ operacion: "A-1", version: 1 }, { operacion: "A-2", version: 2 }] });
      const { epoca } = r;
      expect((await pedir("GET", `/v1/movimientos?desde=1&epoca=${epoca}`)).json().movimientos).toHaveLength(1);
      expect((await pedir("GET", `/v1/movimientos?desde=2&epoca=${epoca}`)).json()).toMatchObject({ hasta: 2, movimientos: [] });
    });

    it.each(["abc", "-1", "1.5", "1e3", "99999999999999999999", " 1", "0x10", ""])("desde=%j no es un número entero", async (desde) => {
      const r = await pedir("GET", `/v1/movimientos?desde=${encodeURIComponent(desde)}&epoca=e`);
      expect(r.statusCode).toBe(400);
    });

    it("con un cursor hace falta la época: sin ella no se sabe si es de antes de una restauración", async () => {
      const r = await pedir("GET", "/v1/movimientos?desde=5");
      expect(r.statusCode).toBe(400);
      expect(r.json().codigo).toBe("epoca_requerida");
      expect((await pedir("GET", "/v1/movimientos")).statusCode).toBe(200);
      expect((await pedir("GET", "/v1/movimientos?desde=0")).statusCode).toBe(200);
    });

    it("una época o un cursor repetidos o larguísimos se rechazan por tipo, no por casualidad", async () => {
      expect((await pedir("GET", "/v1/movimientos?desde=1&epoca=a&epoca=b")).statusCode).toBe(400);
      expect((await pedir("GET", `/v1/movimientos?desde=1&epoca=${"a".repeat(500)}`)).statusCode).toBe(400);
      expect((await pedir("GET", "/v1/retenidos?despues=a&despues=b")).statusCode).toBe(400);
      expect((await pedir("GET", `/v1/retenidos?despues=${"a".repeat(500)}`)).statusCode).toBe(400);
      expect((await pedir("GET", "/v1/retenidos?tipo=sospechoso&tipo=descartado")).statusCode).toBe(400);
    });

    it("cada usuario ve solo lo suyo", async () => {
      const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
      buzon.guardar(otro.usuario.id, aviso("DE-OTRO"));
      expect((await pedir("GET", "/v1/movimientos")).json().movimientos).toEqual([]);
      expect((await pedir("GET", "/v1/movimientos", { token: otro.token })).json().movimientos).toHaveLength(1);
    });

    it("con la época vieja entrega todo de nuevo", async () => {
      buzon.guardar(id, aviso("A-1"));
      buzon.guardar(id, aviso("A-2"));
      const { epoca } = (await pedir("GET", "/v1/movimientos")).json();
      expect((await pedir("GET", `/v1/movimientos?desde=2&epoca=${epoca}`)).json().movimientos).toEqual([]);
      buzon.cambiarEpoca();
      expect((await pedir("GET", `/v1/movimientos?desde=2&epoca=${epoca}`)).json().movimientos).toHaveLength(2);
    });

    it("confirma lo entregado, y rechaza lo demás con 409", async () => {
      buzon.guardar(id, aviso("A-1"));
      const { epoca } = (await pedir("GET", "/v1/movimientos")).json();
      expect((await pedir("POST", "/v1/confirmacion", { payload: { epoca, hasta: 1 } })).statusCode).toBe(204);
      for (const payload of [{ epoca: "otra", hasta: 1 }, { epoca, hasta: 99 }]) {
        const r = await pedir("POST", "/v1/confirmacion", { payload });
        expect(r.statusCode).toBe(409);
        expect(r.json().codigo).toBe("epoca_distinta");
      }
    });

    it.each([[{}], [{ epoca: 1, hasta: 1 }], [{ epoca: "e", hasta: "1" }], [{ epoca: "e", hasta: 1.5 }], [{ epoca: "e", hasta: null }], [null], [[]]])("una confirmación mal formada %j: 400", async (payload) => {
      expect((await pedir("POST", "/v1/confirmacion", { payload })).statusCode).toBe(400);
    });

    it("un cuerpo enorme se rechaza antes de leerlo", async () => {
      const r = await pedir("POST", "/v1/confirmacion", { payload: { epoca: "x".repeat(10_000), hasta: 1 } });
      expect(r.statusCode).toBe(413);
    });
  });

  describe("retenidos", () => {
    const retenido = (id2: string, tipo: "sospechoso" | "descartado", recibido: number) => ({ id: id2, usuario: id, tipo, motivos: ["firma_no_valida"], sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido }, contenido: Buffer.from("From: banco@x.example\r\nSubject: Aviso\r\n\r\n") });

    it("lista con remitente y asunto, filtra por tipo y sigue con el cursor", async () => {
      for (let i = 0; i < 5; i++) retenidos.guardar(retenido(`r${i}`, i % 2 === 0 ? "sospechoso" : "descartado", 100 + i), 1);
      const todos = (await pedir("GET", "/v1/retenidos")).json();
      expect(todos).toMatchObject({ ilegibles: 0, siguiente: null });
      expect(todos.retenidos).toHaveLength(5);
      expect(todos.retenidos[0]).toMatchObject({ asunto: "Aviso", remitente: "banco@x.example" });
      expect((await pedir("GET", "/v1/retenidos?tipo=sospechoso")).json().retenidos).toHaveLength(3);
      expect((await pedir("GET", "/v1/retenidos?tipo=otro")).statusCode).toBe(400);
    });

    it("el cursor es opaco y uno roto es un 400", async () => {
      for (let i = 0; i < 150; i++) retenidos.guardar(retenido(`r${String(i).padStart(3, "0")}`, "sospechoso", 100 + i), 1);
      const primera = (await pedir("GET", "/v1/retenidos")).json();
      expect(primera.retenidos).toHaveLength(100);
      expect(typeof primera.siguiente).toBe("string");
      const segunda = (await pedir("GET", `/v1/retenidos?despues=${primera.siguiente}`)).json();
      expect(segunda.retenidos).toHaveLength(50);
      for (const malo of ["x", "!!", Buffer.from("[1]").toString("base64url"), Buffer.from('["a",1]').toString("base64url"), Buffer.from("{}").toString("base64url")]) {
        expect((await pedir("GET", `/v1/retenidos?despues=${malo}`)).statusCode).toBe(400);
      }
    });

    it("con la clave mal puesta dice 503 sin detalle, y no marca nada como visto", async () => {
      retenidos.guardar(retenido("a", "sospechoso", 1), 1);
      const mala = new Retenidos(db, new Cifrador(`${CLAVE}-otra`));
      const otraApi = crearApi("silent");
      registrarRutasDeLaApp(otraApi, { usuarios, buzon, retenidos: mala, procesador: { iaDetenida: false, despertar: () => {}, vuelta: async () => [] }, pendientes: async () => 0, dominio: "x.example", ahora: () => 5 });
      const r = await otraApi.inject({ method: "GET", url: "/v1/retenidos", headers: { authorization: `Bearer ${token}` } });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ codigo: "clave_no_sirve", mensaje: "el servidor no puede abrir los correos retenidos" });
      expect((db.prepare("SELECT visto FROM retenido").get() as { visto: number | null }).visto).toBeNull();
      await otraApi.close();
    });

    it("cada usuario ve solo lo suyo", async () => {
      retenidos.guardar(retenido("mio", "sospechoso", 1), 1);
      const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
      expect((await pedir("GET", "/v1/retenidos", { token: otro.token })).json().retenidos).toEqual([]);
    });
  });

  it("fuentes: solo lectura y solo las suyas", async () => {
    usuarios.altaDeFuente(id, "avisos@banco.example", null);
    const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
    usuarios.altaDeFuente(otro.usuario.id, "otra@banco.example", null);
    expect((await pedir("GET", "/v1/fuentes")).json()).toEqual({ fuentes: [{ direccion: "avisos@banco.example", dominio: "banco.example", plantilla: null, modo: "observacion" }] });
    expect((await pedir("POST", "/v1/fuentes", { payload: {} })).statusCode).toBe(404);
  });

  describe("reintentar", () => {
    it("despierta al procesador y contesta enseguida", async () => {
      const r = await pedir("POST", "/v1/ia/reintentar");
      expect(r.statusCode).toBe(202);
      expect(despertares).toBe(1);
    });

    it("con el tipo JSON y el cuerpo vacío también anda", async () => {
      const r = await api.inject({ method: "POST", url: "/v1/ia/reintentar", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      expect(r.statusCode).toBe(202);
    });

    it("si la pasada falla, no tumba al servidor ni a quien lo pidió", async () => {
      const sinAtender: unknown[] = [];
      const alerta = (e: unknown) => sinAtender.push(e);
      process.on("unhandledRejection", alerta);
      pasadaRechaza = true;
      expect((await pedir("POST", "/v1/ia/reintentar")).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 30));
      process.off("unhandledRejection", alerta);
      expect(sinAtender).toEqual([]);
      expect(log).toContain("pasada fallida");
    });

    it("no se puede pedir en bucle: por usuario y en total", async () => {
      const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
      expect((await pedir("POST", "/v1/ia/reintentar")).statusCode).toBe(202);
      reloj += 1_000;
      expect((await pedir("POST", "/v1/ia/reintentar")).statusCode).toBe(429);
      expect((await pedir("POST", "/v1/ia/reintentar", { token: otro.token })).statusCode).toBe(429);
      reloj += 6_000;
      expect((await pedir("POST", "/v1/ia/reintentar", { token: otro.token })).statusCode).toBe(202);
      expect((await pedir("POST", "/v1/ia/reintentar")).statusCode).toBe(429);
      reloj += 31_000;
      expect((await pedir("POST", "/v1/ia/reintentar")).statusCode).toBe(202);
      expect(despertares).toBe(3);
    });
  });

  describe("límites", () => {
    it("quien falla muchas veces desde la misma dirección pasa a recibir 429, pero un token bueno nunca se bloquea", async () => {
      for (let i = 0; i < 30; i++) expect((await pedir("GET", "/v1/estado", { token: "x".repeat(30) })).statusCode).toBe(401);
      const r = await pedir("GET", "/v1/estado", { token: "x".repeat(30) });
      expect(r.statusCode).toBe(429);
      expect(r.json().codigo).toBe("demasiados_pedidos");
      // detrás de un proxy la dirección es la de todos: los demás usuarios siguen entrando
      expect((await pedir("GET", "/v1/estado")).statusCode).toBe(200);
      reloj += 61_000;
      expect((await pedir("GET", "/v1/estado", { token: "x".repeat(30) })).statusCode).toBe(401);
    });

    it("un usuario no puede pedir sin freno", async () => {
      for (let i = 0; i < 300; i++) expect((await pedir("GET", "/v1/estado")).statusCode).toBe(200);
      expect((await pedir("GET", "/v1/estado")).statusCode).toBe(429);
      const otro = usuarios.alta({ ...ALTA, correo: "b@ejemplo.example" });
      expect((await pedir("GET", "/v1/estado", { token: otro.token })).statusCode).toBe(200);
      reloj += 61_000;
      expect((await pedir("GET", "/v1/estado")).statusCode).toBe(200);
    });

    it("pedir sin que haya nada nuevo no toma el candado de escritura", async () => {
      const otra = new DatabaseSync(join(carpeta, "base.db"));
      otra.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA busy_timeout = 100");
      otra.exec("BEGIN IMMEDIATE");
      try {
        const antes = Date.now();
        expect((await pedir("GET", "/v1/movimientos")).statusCode).toBe(200);
        expect((await pedir("GET", "/v1/retenidos")).statusCode).toBe(200);
        expect(Date.now() - antes).toBeLessThan(90);
      } finally {
        otra.exec("ROLLBACK");
        otra.close();
      }
    });
  });

  it("el log dice de qué dirección viene cada pedido, para poder investigar un abuso", async () => {
    await pedir("GET", "/v1/estado", { token: "x".repeat(30) });
    expect(log).toMatch(/"remoteAddress":"[0-9a-f:.]+"/);
  });

  it("un cuerpo que intenta tocar el prototipo se rechaza", async () => {
    const r = await api.inject({ method: "POST", url: "/v1/confirmacion", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, payload: '{"epoca":"e","hasta":1,"__proto__":{"x":1}}' });
    expect(r.statusCode).toBe(400);
    expect((await api.inject({ method: "POST", url: "/v1/confirmacion", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, payload: "{roto" })).statusCode).toBe(400);
  });

  it("si despertar falla, nadie queda bloqueado por algo que no se hizo", async () => {
    let falla = true;
    const otraApi = crearApi("silent");
    registrarRutasDeLaApp(otraApi, { usuarios, buzon, retenidos, procesador: { iaDetenida: false, despertar: () => { if (falla) throw new Error("disco"); }, vuelta: async () => [] }, pendientes: async () => 0, dominio: "x.example", ahora: () => 1_000 });
    const llamar = () => otraApi.inject({ method: "POST", url: "/v1/ia/reintentar", headers: { authorization: `Bearer ${token}` } });
    expect((await llamar()).statusCode).toBe(500);
    falla = false;
    expect((await llamar()).statusCode).toBe(202);
    await otraApi.close();
  });

  it("lo que viene después del «?» no queda en el log, ni un token mal puesto", async () => {
    await pedir("GET", `/v1/estado?token=${token}`, { token: null });
    expect(log).not.toContain(token);
    expect(log).toContain("/v1/estado");
  });

  it("si el usuario se dio de baja justo ahora, la ruta de fuentes contesta 401 y no 500", async () => {
    const bajas = { autenticar: usuarios.autenticar.bind(usuarios), fuentes: () => { throw new NoExiste("ya no está"); } };
    const otraApi = crearApi("silent");
    registrarRutasDeLaApp(otraApi, { usuarios: bajas, buzon, retenidos, procesador: { iaDetenida: false, despertar: () => {}, vuelta: async () => [] }, pendientes: async () => 0, dominio: "x.example", ahora: () => 1 });
    const r = await otraApi.inject({ method: "GET", url: "/v1/fuentes", headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(401);
    await otraApi.close();
  });
});
