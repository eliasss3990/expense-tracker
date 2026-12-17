import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { interpretar } from "../../src/ia/cliente.js";

const PEDIDO = { id: "p1", tarea: "correo", texto: "Pagaste 5.000", datos: null, esquema: { type: "object" } };
let servidores: Server[] = [];

afterEach(() => {
  for (const s of servidores) {
    s.closeAllConnections();
    s.close();
  }
  servidores = [];
});

async function levantar(atender: RequestListener): Promise<string> {
  const servidor = createServer(atender);
  servidores.push(servidor);
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
}

const responder = (estado: number, cuerpo: unknown): RequestListener => (_pedido, respuesta) => {
  respuesta.writeHead(estado, { "content-type": "application/json" });
  respuesta.end(typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo));
};
const pedir = async (atender: RequestListener, plazoMs = 2_000) => interpretar({ url: await levantar(atender), credencial: "c-1", plazoMs }, PEDIDO);

describe("interpretar", () => {
  it("manda el pedido con la credencial y devuelve el resultado", async () => {
    let visto: unknown;
    const respuesta = await pedir((p, r) => {
      let cuerpo = "";
      p.on("data", (d) => (cuerpo += d));
      p.on("end", () => {
        visto = { ruta: p.url, autorizacion: p.headers.authorization, cuerpo: JSON.parse(cuerpo) };
        responder(200, { id_pedido: "p1", resultado: { monto: 5000 } })(p, r);
      });
    });
    expect(respuesta).toEqual({ tipo: "resultado", resultado: { monto: 5000 } });
    expect(visto).toEqual({ ruta: "/v1/interpretar", autorizacion: "Bearer c-1", cuerpo: { id_pedido: "p1", tarea: "correo", texto: PEDIDO.texto, datos: null, esquema: PEDIDO.esquema } });
  });

  it.each([
    ["de otro pedido", { id_pedido: "p2", resultado: 1 }],
    ["sin resultado", { id_pedido: "p1" }],
    ["que no es JSON", "<html>"],
    ["que es una lista", [1]],
    ["enorme", { id_pedido: "p1", resultado: "a".repeat(300_000) }],
  ])("una respuesta %s no se toma por buena", async (_caso, cuerpo) => {
    expect(await pedir(responder(200, cuerpo))).toEqual({ tipo: "caido", codigo: "respuesta_no_entendida" });
  });

  it.each([
    [429, "cupo_agotado", { tipo: "sin_cupo" }],
    [400, "pedido_invalido", { tipo: "rechazado", codigo: "pedido_invalido" }],
    [400, "contexto_excedido", { tipo: "rechazado", codigo: "contexto_excedido" }],
    [422, "resultado_demasiado_largo", { tipo: "rechazado", codigo: "resultado_demasiado_largo" }],
    [502, "resultado_invalido", { tipo: "rechazado", codigo: "resultado_invalido" }],
    [502, "proveedor_no_disponible", { tipo: "caido", codigo: "proveedor_no_disponible" }],
    [503, "gateway_ocupado", { tipo: "caido", codigo: "gateway_ocupado" }],
    [401, "credencial_invalida", { tipo: "caido", codigo: "credencial_invalida" }],
    [409, "sin_configuracion", { tipo: "caido", codigo: "sin_configuracion" }],
    [400, "tarea_desconocida", { tipo: "caido", codigo: "tarea_desconocida" }],
    [400, "modelo_no_disponible", { tipo: "caido", codigo: "modelo_no_disponible" }],
  ])("%i %s", async (estado, codigo, esperado) => {
    expect(await pedir(responder(estado, { codigo }))).toEqual(esperado);
  });

  it("un código raro no se repite tal cual", async () => {
    expect(await pedir(responder(500, { codigo: "x\ninyectado" }))).toEqual({ tipo: "caido", codigo: "http_500" });
  });

  it("no sigue redirecciones: la credencial no sale de donde se configuró", async () => {
    let llego = false;
    const otro = await levantar((p, r) => {
      llego = true;
      responder(200, {})(p, r);
    });
    const respuesta = await pedir((_p, r) => r.writeHead(307, { location: `${otro}/v1/interpretar` }).end());
    expect(respuesta).toEqual({ tipo: "caido", codigo: "redirigido" });
    expect(llego).toBe(false);
  });

  it("un 413 sin código es por ese texto", async () => {
    expect(await pedir(responder(413, "<html>"))).toEqual({ tipo: "rechazado", codigo: "http_413" });
  });

  it("el estado alcanza para el cupo y el tamaño, diga lo que diga el cuerpo", async () => {
    expect(await pedir(responder(429, "<html>"))).toEqual({ tipo: "sin_cupo" });
    expect(await pedir(responder(413, { codigo: "otra_cosa" }))).toEqual({ tipo: "rechazado", codigo: "otra_cosa" });
  });

  it.each([
    ["con un salto de línea en la credencial", "http://127.0.0.1:9100", "a\nb"],
    ["con una letra rara en la credencial", "http://127.0.0.1:9100", "a€"],
    ["con usuario en la dirección", "http://u:c@127.0.0.1:9100", "c"],
  ])("una configuración %s se dice aparte", async (_caso, url, credencial) => {
    expect(await interpretar({ url, credencial, plazoMs: 500 }, PEDIDO)).toEqual({ tipo: "caido", codigo: "configuracion_invalida" });
  });

  it("una dirección que no sirve se dice aparte", async () => {
    expect(await interpretar({ url: "ai-gateway:8095", credencial: "c", plazoMs: 500 }, PEDIDO)).toEqual({ tipo: "caido", codigo: "configuracion_invalida" });
  });

  it("sin respuesta a tiempo, también si se queda a mitad del cuerpo", async () => {
    expect(await pedir(() => {}, 100)).toEqual({ tipo: "caido", codigo: "sin_respuesta" });
    expect(await pedir((_p, r) => r.writeHead(200).write('{"id_pedido":'), 100)).toMatchObject({ tipo: "caido" });
  });

  it("sin nadie escuchando", async () => {
    const url = await levantar(() => {});
    servidores.pop()?.close();
    expect(await interpretar({ url, credencial: "c", plazoMs: 500 }, PEDIDO)).toEqual({ tipo: "caido", codigo: "sin_conexion" });
  });
});
