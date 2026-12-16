import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crearApi } from "../../src/http/api.js";
import { ErrorDeApi } from "../../src/http/errores.js";

describe("api", () => {
  let api: FastifyInstance;
  beforeEach(() => {
    api = crearApi("silent");
  });
  afterEach(async () => {
    await api.close();
  });

  it("responde que está sano", async () => {
    const respuesta = await api.inject({ method: "GET", url: "/healthz" });
    expect(respuesta.statusCode).toBe(200);
    expect(respuesta.json()).toEqual({ estado: "ok" });
  });

  it("devuelve un error con forma de código y mensaje en una ruta inexistente", async () => {
    const respuesta = await api.inject({ method: "GET", url: "/nada" });
    expect(respuesta.statusCode).toBe(404);
    expect(respuesta.json()).toEqual({ codigo: "ruta_inexistente", mensaje: "no existe esa ruta o método" });
  });

  it("un cuerpo JSON roto da un error genérico, sin detalles internos", async () => {
    api.post("/eco", async () => ({}));
    const respuesta = await api.inject({ method: "POST", url: "/eco", headers: { "content-type": "application/json" }, payload: "{roto" });
    expect(respuesta.statusCode).toBe(400);
    expect(respuesta.json()).toEqual({ codigo: "pedido_invalido", mensaje: "el pedido no es válido" });
    expect(respuesta.body).not.toMatch(/FST_|Fastify/i);
  });

  it("un fallo inesperado da un 500 genérico y no muestra el error", async () => {
    api.get("/falla", async () => {
      throw new Error("detalle secreto de la base");
    });
    const respuesta = await api.inject({ method: "GET", url: "/falla" });
    expect(respuesta.statusCode).toBe(500);
    expect(respuesta.json()).toEqual({ codigo: "error_interno", mensaje: "falló el servidor" });
    expect(respuesta.body).not.toMatch(/secreto/);
  });

  it("un ErrorDeApi conserva su estado, código y mensaje", async () => {
    api.get("/choque", async () => {
      throw new ErrorDeApi(409, "duplicado", "ya existe");
    });
    const respuesta = await api.inject({ method: "GET", url: "/choque" });
    expect(respuesta.statusCode).toBe(409);
    expect(respuesta.json()).toEqual({ codigo: "duplicado", mensaje: "ya existe" });
  });

  it("el chequeo de salud no deja rastro en el log, y lo demás sí", async () => {
    const lineas: string[] = [];
    const destino = { write: (texto: string) => (lineas.push(texto), true) } as unknown as NodeJS.WritableStream;
    const conLog = crearApi("info", destino);
    await conLog.inject({ method: "GET", url: "/healthz" });
    expect(lineas).toEqual([]);
    await conLog.inject({ method: "GET", url: "/otra" });
    expect(lineas.length).toBeGreaterThan(0);
    await conLog.close();
  });

  it("un cuerpo demasiado grande y un tipo no admitido tienen su código propio", async () => {
    api.post("/uno", { bodyLimit: 10 }, async () => ({}));
    const grande = await api.inject({ method: "POST", url: "/uno", headers: { "content-type": "application/json" }, payload: JSON.stringify({ x: "a".repeat(100) }) });
    expect(grande.statusCode).toBe(413);
    expect(grande.json()).toEqual({ codigo: "cuerpo_muy_grande", mensaje: "el pedido es demasiado grande" });
    const raro = await api.inject({ method: "POST", url: "/uno", headers: { "content-type": "application/xml" }, payload: "<a/>" });
    expect(raro.statusCode).toBe(415);
    expect(raro.json()).toEqual({ codigo: "tipo_no_soportado", mensaje: "el tipo de contenido no se admite" });
  });

  it("un pedido rechazado deja una línea en el log sin su contenido", async () => {
    const lineas: string[] = [];
    const destino = { write: (texto: string) => (lineas.push(texto), true) } as unknown as NodeJS.WritableStream;
    const conLog = crearApi("info", destino);
    conLog.post("/uno", async () => ({}));
    await conLog.inject({ method: "POST", url: "/uno", headers: { "content-type": "application/json" }, payload: "{secreto roto" });
    const rechazo = lineas.find((l) => l.includes("pedido rechazado"));
    expect(rechazo).toBeDefined();
    expect(rechazo).toContain('"estado":400');
    expect(rechazo).not.toContain("secreto");
    await conLog.close();
  });

  it("tiene tiempos límite coherentes contra clientes que mandan el pedido despacio", () => {
    expect(api.server.headersTimeout).toBe(10_000);
    expect(api.server.requestTimeout).toBe(30_000);
    expect(api.server.headersTimeout).toBeLessThanOrEqual(api.server.requestTimeout);
  });
});
