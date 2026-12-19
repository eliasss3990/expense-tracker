import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { INSTRUCCIONES_DEL_CORREO } from "../../src/interpretacion/instrucciones.js";
import { publicarConfiguracion, versionDeLasTareas } from "../../src/interpretacion/publicar.js";

let servidores: Server[] = [];
afterEach(() => {
  for (const s of servidores) {
    s.closeAllConnections();
    s.close();
  }
  servidores = [];
});

async function levantar(atender: (cuerpo: string, ruta: string, metodo: string, autorizacion: string | undefined) => { estado: number; cuerpo?: string }): Promise<{ url: string; vistos: unknown[] }> {
  const vistos: unknown[] = [];
  const servidor = createServer((p, r) => {
    let cuerpo = "";
    p.on("data", (d) => (cuerpo += d));
    p.on("end", () => {
      vistos.push({ ruta: p.url, metodo: p.method, autorizacion: p.headers.authorization, cuerpo: cuerpo === "" ? null : JSON.parse(cuerpo) });
      const { estado, cuerpo: salida } = atender(cuerpo, p.url ?? "", p.method ?? "", p.headers.authorization);
      r.writeHead(estado, { "content-type": "application/json" }).end(salida ?? "");
    });
  });
  servidores.push(servidor);
  await new Promise<void>((ok) => servidor.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`, vistos };
}

describe("publicarConfiguracion", () => {
  it("publica las instrucciones de la tarea con una versión, y devuelve ok con un 204", async () => {
    const { url, vistos } = await levantar(() => ({ estado: 204 }));
    expect(await publicarConfiguracion({ url, credencial: "c-1", modelo: "sonnet", plazoMs: 2000 })).toEqual({ tipo: "ok", version: versionDeLasTareas("sonnet") });
    expect(vistos).toEqual([{ ruta: "/v1/config", metodo: "PUT", autorizacion: "Bearer c-1", cuerpo: expect.objectContaining({ modelo: "sonnet", version: versionDeLasTareas("sonnet"), tareas: { correo: INSTRUCCIONES_DEL_CORREO } }) }]);
  });

  it("una respuesta sin fin no ocupa memoria: se lee solo el principio", async () => {
    const servidor = createServer((_p, r) => {
      r.writeHead(500, { "content-type": "text/plain" });
      const t = setInterval(() => r.write("x".repeat(65_536)), 1);
      r.once("close", () => clearInterval(t));
    });
    servidores.push(servidor);
    await new Promise<void>((ok) => servidor.listen(0, "127.0.0.1", ok));
    const t0 = Date.now();
    const r = await publicarConfiguracion({ url: `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`, credencial: "c", modelo: "m", plazoMs: 5000 });
    expect(r).toEqual({ tipo: "fallo", codigo: "http_500" });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("las instrucciones dicen de dónde sale el año y la hora", () => {
    expect(INSTRUCCIONES_DEL_CORREO).toMatch(/fecha_local_de_recepcion/);
    expect(INSTRUCCIONES_DEL_CORREO).toMatch(/zona del titular/);
  });

  it("las instrucciones no llevan datos de nadie y la versión cambia con ellas", () => {
    expect(INSTRUCCIONES_DEL_CORREO).not.toMatch(/@|https?:\/\//);
    expect(versionDeLasTareas("sonnet")).toMatch(/^[0-9a-f]{12}$/);
    // cambia con el modelo: si no, no serviría para ver qué está publicado
    expect(versionDeLasTareas("haiku")).not.toBe(versionDeLasTareas("sonnet"));
  });

  it.each([
    [400, '{"codigo":"modelo_no_disponible","mensaje":"x"}', "modelo_no_disponible"],
    [401, '{"codigo":"credencial_invalida"}', "credencial_invalida"],
    [400, '{"codigo":"pedido_invalido","mensaje":"contenido del correo secreto"}', "pedido_invalido"],
    [500, "<html>", "http_500"],
    [502, "", "http_502"],
  ])("un %i se dice con su código y sin repetir el mensaje: %j", async (estado, cuerpo, codigo) => {
    const { url } = await levantar(() => ({ estado, cuerpo }));
    const r = await publicarConfiguracion({ url, credencial: "c-1", modelo: "sonnet", plazoMs: 2000 });
    expect(r).toEqual({ tipo: "fallo", codigo });
  });

  it("no sigue redirecciones, no se cuelga y no lanza si no hay nadie", async () => {
    const otro = await levantar(() => ({ estado: 204 }));
    const redirige = await levantar(() => ({ estado: 307, cuerpo: "" }));
    // un 307 sin cabecera de destino no es una redirección; con una sí, y no se sigue
    const conLocation = createServer((_p, r) => r.writeHead(307, { location: `${otro.url}/v1/config` }).end());
    servidores.push(conLocation);
    await new Promise<void>((ok) => conLocation.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(conLocation.address() as AddressInfo).port}`;
    expect(await publicarConfiguracion({ url, credencial: "c", modelo: "m", plazoMs: 2000 })).toEqual({ tipo: "fallo", codigo: "sin_conexion" });
    expect(otro.vistos).toEqual([]);
    expect(redirige.vistos).toEqual([]);
    const colgado = createServer(() => {});
    servidores.push(colgado);
    await new Promise<void>((ok) => colgado.listen(0, "127.0.0.1", ok));
    expect(await publicarConfiguracion({ url: `http://127.0.0.1:${(colgado.address() as AddressInfo).port}`, credencial: "c", modelo: "m", plazoMs: 100 })).toEqual({ tipo: "fallo", codigo: "sin_respuesta" });
    expect(await publicarConfiguracion({ url: "http://127.0.0.1:1", credencial: "c", modelo: "m", plazoMs: 500 })).toMatchObject({ tipo: "fallo" });
  });

  it.each([["ai-gateway:8095", "c"], ["http://u:p@127.0.0.1:9", "c"], ["http://127.0.0.1:9", "a\nb"], ["http://127.0.0.1:9", "a€"]])("una configuración inválida (%s) se dice aparte", async (url, credencial) => {
    expect(await publicarConfiguracion({ url, credencial, modelo: "m", plazoMs: 500 })).toEqual({ tipo: "fallo", codigo: "configuracion_invalida" });
  });
});
