import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { apagar } from "../src/apagado.js";
import { crearApi } from "../src/http/api.js";

async function escuchar(api: ReturnType<typeof crearApi>): Promise<number> {
  await api.listen({ port: 0, host: "127.0.0.1" });
  const direccion = api.server.address();
  if (direccion === null || typeof direccion === "string") throw new Error("sin puerto");
  return direccion.port;
}

describe("apagar", () => {
  it("deja terminar un pedido que está en curso", async () => {
    const api = crearApi("silent");
    api.get("/lento", async () => {
      await new Promise((listo) => setTimeout(listo, 300));
      return { termino: true };
    });
    const puerto = await escuchar(api);
    const respuesta = fetch(`http://127.0.0.1:${puerto}/lento`);
    await new Promise((listo) => setTimeout(listo, 100));
    await apagar(api, 5000);
    const resultado = await respuesta;
    expect(resultado.status).toBe(200);
    expect(await resultado.json()).toEqual({ termino: true });
  });

  it("corta un cliente lento pasado el plazo y no se cuelga", async () => {
    const api = crearApi("silent");
    const puerto = await escuchar(api);
    const cliente = connect(puerto, "127.0.0.1");
    cliente.on("error", () => {});
    await new Promise((listo) => cliente.once("connect", listo));
    cliente.write("GET /healthz HTTP/1.1\r\nHost: x\r\n");
    await new Promise((listo) => setTimeout(listo, 200));
    const inicio = Date.now();
    const plazo = new Promise<string>((resolver) => setTimeout(() => resolver("colgado"), 3000));
    const cierre = apagar(api, 400).then(() => "cerrado");
    expect(await Promise.race([cierre, plazo])).toBe("cerrado");
    expect(Date.now() - inicio).toBeGreaterThanOrEqual(350);
    cliente.destroy();
  });
});
