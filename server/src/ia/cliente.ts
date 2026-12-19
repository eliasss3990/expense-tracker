/** Habla con el servicio de IA. Nunca lanza: cada resultado dice qué hacer. */

export interface OpcionesDelServicioDeIa {
  /** Dirección base, de la configuración. */
  readonly url: string;
  readonly credencial: string;
  readonly plazoMs: number;
  readonly pedir?: typeof fetch;
}

export interface PedidoDeInterpretacion {
  readonly id: string;
  readonly tarea: string;
  readonly texto: string;
  readonly datos: Readonly<Record<string, unknown>> | null;
  readonly esquema: Readonly<Record<string, unknown>>;
}

export type RespuestaDeIa =
  | { readonly tipo: "resultado"; readonly resultado: unknown }
  /** El servicio no anda o está mal configurado: no es culpa de lo que se mandó. */
  | { readonly tipo: "caido"; readonly codigo: string }
  | { readonly tipo: "sin_cupo" }
  /** Ese pedido no se puede interpretar. Si le pasa a todos, el problema no es el texto. */
  | { readonly tipo: "rechazado"; readonly codigo: string };

const MAX_BYTES_DE_RESPUESTA = 256 * 1024;
/** Repetir lo mismo daría lo mismo. El resto de los errores son del servicio. */
const DEL_CONTENIDO = new Set(["pedido_invalido", "contexto_excedido", "resultado_demasiado_largo", "resultado_invalido"]);

export async function interpretar(opciones: OpcionesDelServicioDeIa, pedido: PedidoDeInterpretacion): Promise<RespuestaDeIa> {
  const { url, credencial, plazoMs, pedir = fetch } = opciones;
  const destino = `${url.replace(/\/+$/, "")}/v1/interpretar`;
  if (!sirve(destino, credencial)) return { tipo: "caido", codigo: "configuracion_invalida" };
  try {
    const respuesta = await pedir(destino, {
      method: "POST",
      headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" },
      body: JSON.stringify({ id_pedido: pedido.id, tarea: pedido.tarea, texto: pedido.texto, datos: pedido.datos, esquema: pedido.esquema }),
      // seguir una redirección llevaría la credencial y el correo a otro lado
      redirect: "error",
      signal: AbortSignal.timeout(plazoMs),
    });
    const cuerpo = await leerJson(respuesta);
    if (respuesta.status === 200) {
      const valido = cuerpo !== undefined && cuerpo["id_pedido"] === pedido.id && Object.hasOwn(cuerpo, "resultado");
      return valido ? { tipo: "resultado", resultado: cuerpo["resultado"] } : { tipo: "caido", codigo: "respuesta_no_entendida" };
    }
    const informado = cuerpo?.["codigo"];
    const codigo = typeof informado === "string" && /^[a-z_]{1,60}$/.test(informado) ? informado : `http_${respuesta.status}`;
    if (respuesta.status === 429 || codigo === "cupo_agotado") return { tipo: "sin_cupo" };
    return respuesta.status === 413 || DEL_CONTENIDO.has(codigo) ? { tipo: "rechazado", codigo } : { tipo: "caido", codigo };
  } catch (error) {
    return { tipo: "caido", codigo: porQueFallo(error) };
  }
}

/** Con algo de esto `fetch` fallaría como si fuera la red. */
export function sirve(destino: string, credencial: string): boolean {
  const url = URL.parse(destino);
  return url !== null && ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "" && /^[\x21-\x7e]+$/.test(credencial);
}

/** Sin el mensaje del error, que puede repetir lo que se mandó. */
function porQueFallo(error: unknown): string {
  if (!(error instanceof Error)) return "sin_conexion";
  if (error.name === "TimeoutError") return "sin_respuesta";
  return error.cause instanceof Error && error.cause.message.includes("redirect") ? "redirigido" : "sin_conexion";
}

/** `undefined` si no es un objeto JSON o es demasiado grande. */
async function leerJson(respuesta: Response): Promise<Record<string, unknown> | undefined> {
  const bloques: Uint8Array[] = [];
  let leidos = 0;
  for await (const bloque of respuesta.body ?? []) {
    leidos += bloque.length;
    if (leidos > MAX_BYTES_DE_RESPUESTA) return undefined;
    bloques.push(bloque);
  }
  try {
    const valor: unknown = JSON.parse(Buffer.concat(bloques).toString("utf8"));
    return typeof valor === "object" && valor !== null && !Array.isArray(valor) ? (valor as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
