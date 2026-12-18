import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { ErrorDeApi } from "./errores.js";

const TIEMPO_DE_CABECERAS_MS = 10_000; // no puede ser mayor que el del pedido
const TIEMPO_DEL_PEDIDO_MS = 30_000;
const TIEMPO_DE_CONEXION_MS = 60_000;
const REVISION_DE_TIEMPOS_MS = 5_000;

const CODIGOS_PROPIOS: Readonly<Record<number, { codigo: string; mensaje: string }>> = {
  413: { codigo: "cuerpo_muy_grande", mensaje: "el pedido es demasiado grande" },
  415: { codigo: "tipo_no_soportado", mensaje: "el tipo de contenido no se admite" },
};

/** `proxiesDeConfianza`: las direcciones de quien reenvía los pedidos; solo de ellos se cree el `X-Forwarded-For`. */
export function crearApi(nivelDeLog: string, destinoDelLog?: NodeJS.WritableStream, proxiesDeConfianza: readonly string[] = []): FastifyInstance {
  // "idle": al apagar se cierran las conexiones ociosas y las demás terminan lo suyo (ver apagado.ts)
  const api = Fastify({
    ...(proxiesDeConfianza.length > 0 && { trustProxy: [...proxiesDeConfianza] }),
    logger: {
      level: nivelDeLog,
      // sin lo que viene después del «?»: ahí podría venir un token mal puesto
      serializers: { req: (pedido: { method?: string; url?: string; id?: string; ip?: string; socket?: { remoteAddress?: string } }) => ({ method: pedido.method, url: (pedido.url ?? "").split("?")[0], id: pedido.id, remoteAddress: pedido.ip ?? pedido.socket?.remoteAddress }) },
      ...(destinoDelLog && { stream: destinoDelLog }),
    },
    forceCloseConnections: "idle",
    // contra clientes que mandan el pedido byte a byte
    requestTimeout: TIEMPO_DEL_PEDIDO_MS,
    connectionTimeout: TIEMPO_DE_CONEXION_MS,
    // Node revisa los tiempos límite solo cada tanto (por defecto 30 s): sin esto el corte llega muy tarde
    http: { connectionsCheckingInterval: REVISION_DE_TIEMPOS_MS, headersTimeout: TIEMPO_DE_CABECERAS_MS },
  });
  // el chequeo de salud se consulta seguido: no deja rastro en el log
  api.get("/healthz", { logLevel: "silent" }, async () => ({ estado: "ok" }));
  api.setNotFoundHandler((_pedido, respuesta) => {
    void respuesta.code(404).send({ codigo: "ruta_inexistente", mensaje: "no existe esa ruta o método" });
  });
  // un error nunca muestra su detalle interno: solo los de ErrorDeApi dicen su código y mensaje
  api.setErrorHandler((error: FastifyError | ErrorDeApi, pedido, respuesta) => {
    if (error instanceof ErrorDeApi) {
      void respuesta.code(error.estado).send({ codigo: error.codigo, mensaje: error.message });
      return;
    }
    const estado = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (estado === 500) {
      pedido.log.error({ err: error }, "error interno");
      void respuesta.code(500).send({ codigo: "error_interno", mensaje: "falló el servidor" });
      return;
    }
    // el motivo queda en el log (sin el contenido del pedido)
    pedido.log.warn({ estado, causa: error.code }, "pedido rechazado");
    const propio = CODIGOS_PROPIOS[estado] ?? { codigo: "pedido_invalido", mensaje: "el pedido no es válido" };
    void respuesta.code(estado).send(propio);
  });
  return api;
}
