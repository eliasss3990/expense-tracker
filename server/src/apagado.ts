import type { FastifyInstance } from "fastify";

/** Cada cuánto se cierran las conexiones que van quedando ociosas mientras se espera. */
const REVISION_MS = 50;

/** Deja terminar lo que está en curso; pasado el plazo, corta lo que siga abierto (por ejemplo un cliente lento). */
export async function apagar(api: FastifyInstance, plazoMs: number): Promise<void> {
  const corte = setTimeout(() => api.server.closeAllConnections(), plazoMs);
  // una conexión que acaba de terminar su pedido queda abierta por keep-alive y retrasaría el cierre
  const limpieza = setInterval(() => api.server.closeIdleConnections(), REVISION_MS);
  try {
    await api.close();
  } finally {
    clearTimeout(corte);
    clearInterval(limpieza);
  }
}
