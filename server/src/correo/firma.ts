import { createHash } from "node:crypto";
import { resolve } from "node:dns/promises";
import { dkimVerify } from "mailauth";
import addressparser from "nodemailer/lib/addressparser/index.js";
import { partirMensaje, type Cabecera, type Mensaje } from "./cabeceras.js";

export type Resolver = (nombre: string, tipo: string) => Promise<unknown>;

export type Veredicto =
  | { readonly estado: "valida"; readonly remitente: string; readonly dominio: string; readonly huella: string }
  | { readonly estado: "sospechosa"; readonly motivo: string }
  /** No se pudo saber (DNS caído): hay que volver a intentar, no es una firma mala. */
  | { readonly estado: "reintentar"; readonly motivo: string };

/** Tienen que estar una sola vez y cubiertas por la firma. */
const OBLIGATORIAS = ["from", "to", "subject", "date", "content-type"];
/** Puede faltar, pero si está, una sola vez y cubierta: cambia cómo se lee el cuerpo. */
const OPCIONALES = ["content-transfer-encoding", "content-disposition"];
/** Firmas del mismo dominio que se admiten en un correo; un banco pone una o dos. */
const MAX_FIRMAS = 20;

const sospechosa = (motivo: string): Veredicto => ({ estado: "sospechosa", motivo });

/**
 * Las etiquetas de una cabecera DKIM-Signature. Solo minúsculas sin acentos ni espacios raros: la librería
 * no distingue mayúsculas y recorta espacios Unicode, y con «d=banco; D=otro» verificaría contra otro.
 */
function etiquetas(cabecera: Cabecera): Map<string, string> | undefined {
  const mapa = new Map<string, string>();
  for (const parte of cabecera.valor.split(";")) {
    if (parte.trim() === "") continue;
    const igual = parte.indexOf("=");
    if (igual < 0) return undefined;
    const nombre = /^[ \t]*([a-z]+)[ \t]*$/.exec(parte.slice(0, igual))?.[1];
    if (nombre === undefined) return undefined;
    // repetida: distintos lectores podrían quedarse con distinta
    if (mapa.has(nombre)) return undefined;
    mapa.set(nombre, parte.slice(igual + 1).replace(/[ \t]/g, ""));
  }
  return mapa;
}

/** La dirección de `From`, si hay exactamente una. */
function remitenteDe(mensaje: Mensaje): { direccion: string; dominio: string } | undefined {
  const froms = mensaje.cabeceras.filter((c) => c.nombre === "from");
  if (froms.length !== 1) return undefined;
  const direcciones = addressparser(froms[0]!.valor, { flatten: true });
  if (direcciones.length !== 1) return undefined;
  const direccion = (direcciones[0]!.address ?? "").toLowerCase();
  const partes = direccion.split("@");
  if (partes.length !== 2 || partes[0] === "" || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(partes[1]!)) return undefined;
  return { direccion, dominio: partes[1]! };
}

function motivoParaNoConfiar(mensaje: Mensaje, firma: Map<string, string>): string | undefined {
  // con l= se puede agregar contenido al final sin romper la firma
  if (firma.has("l")) return "la firma cubre solo parte del cuerpo";
  const cubiertas = (firma.get("h") ?? "").toLowerCase().split(":");
  for (const nombre of [...OBLIGATORIAS, ...OPCIONALES]) {
    const veces = mensaje.cabeceras.filter((c) => c.nombre === nombre).length;
    if (veces === 0 && OPCIONALES.includes(nombre)) continue;
    if (veces !== 1) return `la cabecera ${nombre} está ${veces} veces`;
    if (!cubiertas.includes(nombre)) return `la firma no cubre ${nombre}`;
  }
  return undefined;
}

/**
 * Identifica el correo por lo que dice, no por cómo está firmado: con dos firmas, o al quitar una,
 * sigue siendo el mismo. Tolera los mismos cambios de espacios que la firma.
 */
function huellaDe(mensaje: Mensaje): string {
  const hash = createHash("sha256");
  for (const nombre of [...OBLIGATORIAS, ...OPCIONALES]) {
    const valor = mensaje.cabeceras.find((c) => c.nombre === nombre)?.valor;
    hash.update(`${nombre}:${valor?.replace(/[ \t]+/g, " ").trim() ?? ""}\n`, "latin1");
  }
  return hash.update(cuerpoNormalizado(mensaje.resto), "latin1").digest("hex");
}

/**
 * El cuerpo sin las diferencias que la firma no ve: fin de línea suelto o completo, espacios repetidos o al
 * final de línea, líneas vacías al final. Se recorre línea por línea: una expresión anclada al final del
 * texto tarda un tiempo cuadrático.
 */
function cuerpoNormalizado(cuerpo: Buffer): string {
  const lineas = cuerpo
    .toString("latin1")
    .split("\n")
    .map((linea) => {
      const sinRetorno = linea.endsWith("\r") ? linea.slice(0, -1) : linea;
      const junta = sinRetorno.replace(/[ \t]+/g, " ");
      return junta.endsWith(" ") ? junta.slice(0, -1) : junta;
    });
  while (lineas.length > 0 && lineas[lineas.length - 1] === "") lineas.pop();
  return lineas.join("\n");
}

/** Solo responde las claves de ese dominio; cualquier otra consulta que pida el correo «no existe». */
export function soloDelDominio(resolver: Resolver, dominio: string): Resolver {
  const sufijo = `._domainkey.${dominio}`;
  return async (nombre, tipo) => {
    if (!nombre.toLowerCase().endsWith(sufijo)) throw Object.assign(new Error("consulta no permitida"), { code: "ENOTFOUND" });
    return resolver(nombre, tipo);
  };
}

/**
 * Lo que se le da a la librería: las firmas DKIM del remitente y ninguna de otro, ni cabeceras ARC, salvo
 * que alguna firma del remitente las cubra (sin ellas no verificaría).
 */
export function cabecerasAVerificar(cabeceras: readonly Cabecera[], delRemitente: readonly Cabecera[]): Cabecera[] {
  const cubiertas = new Set(delRemitente.flatMap((c) => (etiquetas(c)?.get("h") ?? "").toLowerCase().split(":")));
  return cabeceras.filter((c) => {
    const esFirma = c.nombre === "dkim-signature";
    if (!esFirma && !c.nombre.startsWith("arc-")) return true;
    return delRemitente.includes(c) || cubiertas.has(c.nombre);
  });
}

export interface Comprobado {
  readonly status: { readonly result: string; readonly comment?: string | false };
  readonly signingDomain?: string;
  /** El valor de `b=` de la firma a la que se refiere. */
  readonly signature?: string;
  readonly signingHeaders?: { readonly keys?: string };
}

/** Lo que se exige al resultado, por si la librería leyó la firma distinto que este módulo. */
export function cubre(resultado: Comprobado, mensaje: Mensaje, dominio: string): boolean {
  if (resultado.signingDomain?.toLowerCase() !== dominio) return false;
  const cubiertas = (resultado.signingHeaders?.keys ?? "").toLowerCase().split(":").map((c) => c.trim());
  return [...OBLIGATORIAS, ...OPCIONALES.filter((n) => mensaje.cabeceras.some((c) => c.nombre === n))].every((n) => cubiertas.includes(n));
}

/**
 * Comprueba que el mensaje lo firmó el dominio de su remitente y que la firma cubre lo que se va a leer.
 * Solo se consulta el DNS de ese dominio. `recibido` es cuándo llegó (ms): el vencimiento de una firma se
 * mide contra ese momento, no contra cuando se la revisa.
 */
export async function verificarFirma(crudo: Buffer, resolver: Resolver = resolve, recibido?: number): Promise<Veredicto> {
  const mensaje = partirMensaje(crudo);
  if (!mensaje) return sospechosa("no tiene la forma de un correo");
  const remitente = remitenteDe(mensaje);
  if (!remitente) return sospechosa("el remitente no es una sola dirección");

  const delDominio = mensaje.cabeceras.filter(
    (c) => c.nombre === "dkim-signature" && etiquetas(c)?.get("d")?.toLowerCase() === remitente.dominio,
  );
  if (delDominio.length === 0) return sospechosa("sin firma del dominio del remitente");

  const soloDelRemitente = soloDelDominio(resolver, remitente.dominio);

  if (delDominio.length > MAX_FIRMAS) return sospechosa("demasiadas firmas del dominio");

  // una sola pasada: el cuerpo se resume una vez para todas las firmas
  const cabeceras = cabecerasAVerificar(mensaje.cabeceras, delDominio);
  const texto = Buffer.concat([Buffer.from(cabeceras.map((c) => c.crudo).join(""), "latin1"), mensaje.resto]);
  const opciones = { resolver: soloDelRemitente, rejectRsaSha1: true, minBitLength: 1024, maxSignatures: 2 * MAX_FIRMAS, ...(recibido !== undefined && { curTime: new Date(recibido) }) };
  const { results } = await dkimVerify(texto, opciones as never);

  let motivo = "la firma no es válida";
  let sinRespuesta = false;
  for (const resultado of results as Comprobado[]) {
    // las reglas se exigen a la misma firma que se verificó (si hay dos iguales, a las dos)
    const suyas = delDominio.filter((c) => etiquetas(c)!.get("b") === resultado.signature?.replace(/[ \t\r\n]/g, ""));
    const problema = suyas.map((c) => motivoParaNoConfiar(mensaje, etiquetas(c)!)).find((p) => p !== undefined);
    if (suyas.length === 0) motivo = "lo verificado no es lo que dice la firma";
    else if (problema !== undefined) motivo = problema;
    else if (resultado.status.result === "temperror") sinRespuesta = true;
    else if (resultado.status.result !== "pass") {
      if (resultado.status.comment) motivo = `la firma no es válida: ${resultado.status.comment}`;
    } else if (!cubre(resultado, mensaje, remitente.dominio)) motivo = "lo verificado no es lo que dice la firma";
    else return { estado: "valida", remitente: remitente.direccion, dominio: remitente.dominio, huella: huellaDe(mensaje) };
  }
  return sinRespuesta ? { estado: "reintentar", motivo: "no se pudo consultar la clave del firmante" } : sospechosa(motivo);
}
