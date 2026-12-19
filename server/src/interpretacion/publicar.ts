import { createHash } from "node:crypto";
import { sirve } from "../ia/cliente.js";
import { INSTRUCCIONES_DEL_CORREO, TAREA_DEL_CORREO } from "./instrucciones.js";

export interface OpcionesDePublicacion {
  readonly url: string;
  readonly credencial: string;
  /** Uno de los modelos que el servicio de IA permite. */
  readonly modelo: string;
  readonly plazoMs: number;
  readonly pedir?: typeof fetch;
}

export type ResultadoDePublicacion = { readonly tipo: "ok"; readonly version: string } | { readonly tipo: "fallo"; readonly codigo: string };

const MAX_BYTES_DE_RESPUESTA = 4096;

const INSTRUCCIONES_DE_CHAT = "Este servicio solo lee correos para extraer los datos de una operación. No conversa.";

/** Cambia con lo publicado (instrucciones y modelo): sirve para ver en el servicio de IA qué versión está puesta. */
export const versionDeLasTareas = (modelo: string): string => createHash("sha256").update(JSON.stringify([INSTRUCCIONES_DE_CHAT, modelo, TAREA_DEL_CORREO, INSTRUCCIONES_DEL_CORREO])).digest("hex").slice(0, 12);

/**
 * Le dice al servicio de IA cómo leer un correo. Hay que hacerlo al arrancar y cada vez que se rota la credencial
 * (rotarla borra lo publicado). Nunca lanza: si no se pudo, dice por qué sin repetir lo que contestó el servicio.
 */
export async function publicarConfiguracion({ url, credencial, modelo, plazoMs, pedir = fetch }: OpcionesDePublicacion): Promise<ResultadoDePublicacion> {
  const destino = `${url.replace(/\/+$/, "")}/v1/config`;
  if (!sirve(destino, credencial)) return { tipo: "fallo", codigo: "configuracion_invalida" };
  try {
    const respuesta = await pedir(destino, {
      method: "PUT",
      headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" },
      body: JSON.stringify({
        // el servicio exige instrucciones para el chat; esta aplicación no lo usa para eso
        instrucciones: INSTRUCCIONES_DE_CHAT,
        modelo,
        tareas: { [TAREA_DEL_CORREO]: INSTRUCCIONES_DEL_CORREO },
        version: versionDeLasTareas(modelo),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(plazoMs),
    });
    // solo el principio: una respuesta sin fin no puede ocupar memoria ni dejar la conexión abierta
    const cuerpo = await leerPrincipio(respuesta, MAX_BYTES_DE_RESPUESTA);
    if (respuesta.status === 204) return { tipo: "ok", version: versionDeLasTareas(modelo) };
    const codigo = /"codigo"\s*:\s*"([a-z_]{1,60})"/.exec(cuerpo.slice(0, 2000))?.[1];
    return { tipo: "fallo", codigo: codigo ?? `http_${respuesta.status}` };
  } catch (error) {
    return { tipo: "fallo", codigo: error instanceof Error && error.name === "TimeoutError" ? "sin_respuesta" : "sin_conexion" };
  }
}

async function leerPrincipio(respuesta: Response, max: number): Promise<string> {
  const lector = respuesta.body?.getReader();
  if (!lector) return "";
  const partes: Uint8Array[] = [];
  let leidos = 0;
  try {
    while (leidos < max) {
      const { done, value } = await lector.read();
      if (done) break;
      partes.push(value);
      leidos += value.length;
    }
  } catch {
    // lo que haya llegado alcanza
  } finally {
    await lector.cancel().catch(() => {});
  }
  return Buffer.concat(partes).subarray(0, max).toString("utf8");
}
