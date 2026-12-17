import type { Socket } from "node:net";
import { SMTPServer, type SMTPServerDataStream, type SMTPServerSession } from "smtp-server";
import { ColaLlena, CorreoMuyGrande, type ColaDeCorreos } from "../cola/colaDeCorreos.js";
import { Acumulador } from "./acumulador.js";
import type { Alias } from "./alias.js";
import { registroAcotado } from "./registroAcotado.js";

export interface OpcionesDelReceptor {
  readonly cola: Pick<ColaDeCorreos, "guardar">;
  readonly alias: Alias;
  /** Desde qué direcciones se acepta correo; sin esto, desde cualquiera (desarrollo). */
  readonly origen?: {
    permite(ip: string): Promise<boolean>;
    /** La respuesta inmediata, si ya se sabe. */
    conocido?(ip: string): boolean | undefined;
  };
  /** Con qué nombre saluda. */
  readonly nombre: string;
  readonly maxBytes: number;
  readonly maxConexiones: number;
  readonly maxConexionesPorIp: number;
  /** Mensajes que se pueden estar recibiendo a la vez: acota la memoria. */
  readonly maxMensajesALaVez: number;
  /** De esos, cuántos puede ocupar una misma dirección: una sola no puede dejar sin lugar a las demás. */
  readonly maxMensajesPorIp: number;
  /** Lo que puede tardar en llegar un mensaje entero. */
  readonly plazoDeDatosMs: number;
  /** Lo que puede durar una conexión, aunque siga mandando de a poco. */
  readonly duracionMaximaMs: number;
  /** Inactividad tras la que se corta. */
  readonly silencioMaximoMs: number;
  readonly tls?: { readonly key: Buffer; readonly cert: Buffer };
  readonly registrar: (mensaje: string) => void;
}

/**
 * Qué se contesta: 5xx solo cuando reintentar no serviría (alias inexistente, demasiado grande).
 * Todo lo demás que impida recibir es 4xx, para que quien envía vuelva a intentar.
 */
function respuesta(codigo: number, mensaje: string): Error & { responseCode: number } {
  return Object.assign(new Error(mensaje), { responseCode: codigo });
}

/** Casillas inexistentes que se toleran en una conexión antes de cortarla: nadie puede probar direcciones sin fin. */
const MAX_CASILLAS_ERRADAS = 5;

export function crearReceptor(o: OpcionesDelReceptor): SMTPServer {
  let recibiendo = 0;
  const recibiendoPorIp = new Map<string, number>();
  const erradas = new WeakMap<SMTPServerSession, number>();
  let cortar = (_sesion: SMTPServerSession): void => {};
  const rechazosDeOrigen = registroAcotado(o.registrar);
  // aparte: el barrido de desconocidos no puede tapar un problema con los rangos
  const fallosDeOrigen = registroAcotado(o.registrar);
  const servidor = new SMTPServer({
    name: o.nombre,
    banner: "",
    size: o.maxBytes,
    // solo recibe: sin autenticación ni reenvío
    disabledCommands: o.tls ? ["AUTH"] : ["AUTH", "STARTTLS"],
    ...(o.tls && { key: o.tls.key, cert: o.tls.cert, minVersion: "TLSv1.2" as const }),
    authOptional: true,
    disableReverseLookup: true,
    socketTimeout: o.silencioMaximoMs,
    logger: false,
    // no se mandan avisos de entrega, así que no se anuncian
    hideDSN: true,

    // lo que no se pudo decidir al aceptar el socket (primer arranque) se decide acá, antes de cualquier comando
    onConnect(sesion, responder) {
      if (!o.origen) {
        responder();
        return;
      }
      // 4xx y no 5xx: si los rangos cambiaron o no se conocen, quien envía reintenta y no se pierde
      const rechazar = () => {
        responder(respuesta(421, "origen no reconocido, reintentar más tarde"));
        // sin esperar a que el otro lado cierre: hasta entonces ocuparía un lugar
        setImmediate(() => cortar(sesion));
      };
      o.origen.permite(sesion.remoteAddress).then(
        (permitido) => {
          if (permitido) {
            responder();
            return;
          }
          rechazosDeOrigen(`origen no reconocido: ${sesion.remoteAddress}`);
          rechazar();
        },
        (error: unknown) => {
          fallosDeOrigen(`origen sin comprobar: ${error instanceof Error ? error.name : "error"}`);
          rechazar();
        },
      );
    },

    onRcptTo(destino, sesion, responder) {
      const direccion = destino.address.toLowerCase();
      // un destinatario por entrega: así una respuesta nunca vale para unos sí y otros no
      if (sesion.envelope.rcptTo.some((r) => r.address.toLowerCase() !== direccion)) {
        responder(respuesta(452, "de a un destinatario por vez"));
        return;
      }
      o.alias.existe(direccion).then(
        (existe) => {
          if (existe) {
            responder(null);
            return;
          }
          const cuantas = (erradas.get(sesion) ?? 0) + 1;
          erradas.set(sesion, cuantas);
          responder(cuantas > MAX_CASILLAS_ERRADAS ? respuesta(421, "demasiados destinatarios inexistentes") : respuesta(550, "no existe esa casilla"));
        },
        (error: unknown) => {
          o.registrar(`alias: ${error instanceof Error ? error.message : String(error)}`);
          responder(respuesta(451, "no disponible, reintentar más tarde"));
        },
      );
    },

    onData(flujo, sesion, responder) {
      const ip = sesion.remoteAddress;
      const deEsaIp = recibiendoPorIp.get(ip) ?? 0;
      // solo ocupan lugar los mensajes que se van a guardar
      const hayLugar = recibiendo < o.maxMensajesALaVez && deEsaIp < o.maxMensajesPorIp;
      if (hayLugar) {
        recibiendo++;
        recibiendoPorIp.set(ip, deEsaIp + 1);
      }
      const plazo = setTimeout(() => cortar(sesion), o.plazoDeDatosMs);
      recibir(o, flujo, sesion, hayLugar)
        .finally(() => {
          clearTimeout(plazo);
          if (!hayLugar) return;
          recibiendo--;
          const quedan = (recibiendoPorIp.get(ip) ?? 1) - 1;
          if (quedan > 0) recibiendoPorIp.set(ip, quedan);
          else recibiendoPorIp.delete(ip);
        })
        .then(
          () => responder(null),
          (error: unknown) => {
            const e = error as { responseCode?: number; message: string; name: string; code?: string };
            if (e.responseCode !== undefined) {
              responder(e as Error);
              return;
            }
            o.registrar(e.code === "ECONNECTION" ? "entrega interrumpida" : `no se pudo guardar: ${e.name} ${e.code ?? ""}`.trim());
            responder(respuesta(451, "no se pudo guardar, reintentar más tarde"));
          },
        );
    },
  });

  cortar = limitarConexiones(servidor, o, (ip) => rechazosDeOrigen(`origen no reconocido: ${ip}`));
  // un error de protocolo o de red de un cliente no puede tirar el proceso
  // con el código y la dirección se puede diagnosticar; el mensaje no, porque puede traer texto del cliente
  servidor.on("error", (error: Error & { code?: string; remote?: string }) => o.registrar(`conexión: ${error.code ?? error.name} ${error.remote ?? ""}`.trim()));
  return servidor;
}

async function recibir(o: OpcionesDelReceptor, flujo: SMTPServerDataStream, sesion: SMTPServerSession, hayLugar: boolean): Promise<void> {
  // sin lugar se lee igual, sin guardar nada, para poder contestar
  const mensaje = new Acumulador(hayLugar ? o.maxBytes : 0);
  let bytes = 0;
  // por evento y no con «for await»: así cada trozo se copia al llegar y no se apilan millones en la cola del flujo
  await new Promise<void>((listo, fallo) => {
    flujo.on("data", (parte: Buffer) => {
      bytes += parte.length;
      mensaje.agregar(parte);
    });
    flujo.once("end", () => listo());
    flujo.once("error", fallo);
  });
  if (bytes > o.maxBytes) throw respuesta(552, "el mensaje es demasiado grande");
  if (!hayLugar) throw respuesta(451, "ocupado, reintentar más tarde");
  const para = sesion.envelope.rcptTo[0]?.address.toLowerCase();
  if (para === undefined) throw respuesta(451, "falta el destinatario");
  try {
    const de = sesion.envelope.mailFrom === false ? "" : sesion.envelope.mailFrom.address;
    await o.cola.guardar({ de, para, ip: sesion.remoteAddress, recibido: Date.now() }, mensaje.contenido());
  } catch (error) {
    if (error instanceof ColaLlena) throw respuesta(452, "sin lugar, reintentar más tarde");
    if (error instanceof CorreoMuyGrande) throw respuesta(552, "el mensaje es demasiado grande");
    throw error;
  }
}

/**
 * Topes a nivel de socket: valen desde antes del saludo y aunque el cliente no hable SMTP.
 * Devuelve cómo cortar la conexión de una sesión.
 */
function limitarConexiones(servidor: SMTPServer, o: OpcionesDelReceptor, ajeno: (ip: string) => void): (sesion: SMTPServerSession) => void {
  // nada depende del "close" del socket: al pasar a TLS la librería quita todos sus oyentes
  const abiertas = new Map<Socket, { readonly ip: string; readonly puerto: number; readonly hasta: number }>();
  const soltarCerradas = (): void => {
    for (const socket of abiertas.keys()) if (socket.destroyed) abiertas.delete(socket);
  };
  // un solo reloj para todas: un temporizador por conexión retendría las muertas hasta que venza
  const vigilancia = setInterval(() => {
    soltarCerradas();
    for (const [socket, datos] of abiertas) if (Date.now() >= datos.hasta) socket.destroy();
  }, Math.min(1000, o.duracionMaximaMs));
  vigilancia.unref();
  servidor.server.once("close", () => clearInterval(vigilancia));

  servidor.server.prependListener("connection", (socket: Socket) => {
    const ip = socket.remoteAddress ?? "";
    socket.on("error", () => {});
    // quien se sabe ajeno no llega a ocupar un lugar: se lo despide antes de contarlo
    if (o.origen?.conocido?.(ip) === false) {
      ajeno(ip);
      socket.end("421 origen no reconocido, reintentar más tarde\r\n", () => socket.destroy());
      return;
    }
    soltarCerradas();
    let deEsaIp = 0;
    for (const datos of abiertas.values()) if (datos.ip === ip) deEsaIp++;
    if (abiertas.size >= o.maxConexiones || deEsaIp >= o.maxConexionesPorIp) {
      socket.end("421 demasiadas conexiones, reintentar más tarde\r\n");
      socket.destroySoon();
      return;
    }
    abiertas.set(socket, { ip, puerto: socket.remotePort ?? 0, hasta: Date.now() + o.duracionMaximaMs });
  });

  return (sesion) => {
    for (const [socket, datos] of abiertas) {
      if (datos.ip === sesion.remoteAddress && datos.puerto === sesion.remotePort) socket.destroy();
    }
  };
}
