/**
 * Convierte un correo (MIME, HTML) en texto plano. Es lo más expuesto del servidor: lo que llega es de
 * cualquiera que pase el filtro de firma. Por eso corre en un proceso aparte, con el modo de permisos de Node
 * (sin archivos fuera del proyecto, sin procesos hijos, sin red), sin variables de entorno, con tope de memoria
 * y de tiempo, y su salida se vuelve a validar acá.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MAX_BYTES_DE_CORREO } from "./limites.js";

/** Cuánto texto se le pasa a la IA como máximo; el servicio de IA admite 20 000 y queda margen para los datos. */
export const MAX_CARACTERES_DE_TEXTO = 18_000;
const PLAZO_MS = 15_000;
const MEMORIA_MB = 192;
const MAX_BYTES_DE_SALIDA = 4 * 1024 * 1024;
const MAX_ADJUNTOS = 20;
/** Los que esperan su turno, con su correo en memoria. Más que esto no se encola. */
const MAX_EN_ESPERA = 8;
/** Lo mismo que devuelve el trabajador: se limpia todo y recién después se corta a lo que se le pasa a la IA. */
const MAX_TEXTO_DE_SALIDA = 200_000;

export interface Adjunto {
  readonly nombre: string;
  readonly tipo: string;
  readonly tamano: number;
}

export interface CorreoLeido {
  readonly asunto: string;
  readonly de: string;
  readonly para: string;
  /** Las direcciones del From y del To, tal como las entiende el lector del correo. */
  readonly deDirecciones: readonly string[];
  readonly paraDirecciones: readonly string[];
  readonly texto: string;
  /** Se cortó algo: el texto era más largo de lo que se le pasa a la IA, o el HTML más grande de lo que se convierte. */
  readonly truncado: boolean;
  readonly adjuntos: readonly Adjunto[];
}

export class AnalisisFallido extends Error {
  constructor(readonly motivo: "plazo" | "memoria_o_error" | "salida_enorme" | "salida_invalida" | "no_arranco" | "entrada_enorme" | "cola_llena" | "ilegible") {
    super(`no se pudo analizar el correo (${motivo})`);
    this.name = "AnalisisFallido";
  }
}

const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
const RUTA_DEL_TRABAJADOR = fileURLToPath(new URL(`./trabajador.${extension}`, import.meta.url));
const RAIZ_DEL_PROYECTO = fileURLToPath(new URL("../../", import.meta.url));
// solo lo que necesita para arrancar: sus dependencias, su propio archivo y los que lo acompañan. Nada más del
// proyecto (ni un .env, ni una carpeta de datos que alguien haya puesto adentro)
const PERMISOS_DE_LECTURA = [`${RAIZ_DEL_PROYECTO}node_modules`, `${RAIZ_DEL_PROYECTO}package.json`, fileURLToPath(new URL(".", import.meta.url))];

const escalar = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/**
 * Sin controles ni caracteres invisibles que cambian lo que se ve; espacios y líneas en blanco ordenados. Un guion
 * blando o un espacio de ancho cero dentro de un número desaparecen (es lo que ve una persona), y el texto se normaliza
 * (cifras de ancho completo a las comunes).
 */
export function limpiarTexto(texto: string): string {
  return texto
    .normalize("NFKC")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll(/[\p{Cf}\p{Variation_Selector}]/gu, "")
    .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => (c === "\n" || c === "\t" ? c : " "))
    .replaceAll(/[ \t]+/g, " ")
    .replaceAll(/ ?\n ?/g, "\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

const listaDeDirecciones = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" && /^[^\s<>@]{1,64}@[^\s<>@]{1,255}$/.test(x) ? [x.toLowerCase().slice(0, 320)] : [])).slice(0, 20) : []);

export function validar(bruto: unknown): CorreoLeido {
  if (typeof bruto !== "object" || bruto === null || Array.isArray(bruto)) throw new AnalisisFallido("salida_invalida");
  const o = bruto as Record<string, unknown>;
  const limpio = limpiarTexto(escalar(o["texto"], MAX_TEXTO_DE_SALIDA));
  const adjuntos = Array.isArray(o["adjuntos"])
    ? o["adjuntos"].slice(0, MAX_ADJUNTOS).flatMap((a: unknown) => {
        if (typeof a !== "object" || a === null) return [];
        const x = a as Record<string, unknown>;
        return [{ nombre: limpiarTexto(escalar(x["nombre"], 100)).replaceAll("\n", " "), tipo: limpiarTexto(escalar(x["tipo"], 60)).replaceAll("\n", " "), tamano: typeof x["tamano"] === "number" && Number.isFinite(x["tamano"]) ? Math.max(0, Math.trunc(x["tamano"])) : 0 }];
      })
    : [];
  return {
    asunto: limpiarTexto(escalar(o["asunto"], 500)).replaceAll("\n", " "),
    de: limpiarTexto(escalar(o["de"], 500)).replaceAll("\n", " "),
    para: limpiarTexto(escalar(o["para"], 1000)).replaceAll("\n", " "),
    deDirecciones: listaDeDirecciones(o["deDirecciones"]),
    paraDirecciones: listaDeDirecciones(o["paraDirecciones"]),
    texto: limpio.slice(0, MAX_CARACTERES_DE_TEXTO).toWellFormed(),
    truncado: o["recortado"] === true || limpio.length > MAX_CARACTERES_DE_TEXTO,
    adjuntos,
  };
}

/** Cómo se arranca el proceso: lo que no se concede acá, no se puede hacer. */
export const OPCIONES_DE_NODE: readonly string[] = [
  "--permission",
  ...PERMISOS_DE_LECTURA.map((ruta) => `--allow-fs-read=${ruta}`),
  `--max-old-space-size=${MEMORIA_MB}`,
  // el trabajador no necesita evaluar texto como código
  "--disallow-code-generation-from-strings",
];

/** De a un proceso por vez: varios juntos agotarían la memoria del contenedor. */
let turno: Promise<unknown> = Promise.resolve();
let enEspera = 0;

/** `alIniciar` recibe el número del proceso: para poder comprobar que no queda vivo. */
export function analizarCorreo(crudo: Buffer, plazoMs = PLAZO_MS, alIniciar?: (pid: number | undefined) => void): Promise<CorreoLeido> {
  if (crudo.length > MAX_BYTES_DE_CORREO) return Promise.reject(new AnalisisFallido("entrada_enorme"));
  // cada uno que espera guarda su correo en memoria: sin tope, un envío masivo llenaría la del servidor
  if (enEspera >= MAX_EN_ESPERA) return Promise.reject(new AnalisisFallido("cola_llena"));
  enEspera += 1;
  const ejecucion = turno.then(() => correr(crudo, plazoMs, alIniciar));
  turno = ejecucion.catch(() => {}).finally(() => {
    enEspera -= 1;
  });
  return ejecucion;
}

function correr(crudo: Buffer, plazoMs: number, alIniciar: ((pid: number | undefined) => void) | undefined): Promise<CorreoLeido> {
  return new Promise((resolver, rechazar) => {
    const hijo = spawn(
      process.execPath,
      [...OPCIONES_DE_NODE, RUTA_DEL_TRABAJADOR, String(MAX_BYTES_DE_CORREO), String(MAX_TEXTO_DE_SALIDA)],
      // entorno vacío: el proceso no ve claves ni rutas del servidor
      { env: {}, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    alIniciar?.(hijo.pid);
    const salida: Buffer[] = [];
    let bytes = 0;
    let motivo: AnalisisFallido["motivo"] | undefined;
    let terminado = false;
    const terminar = (accion: () => void): void => {
      if (terminado) return;
      terminado = true;
      clearTimeout(plazo);
      accion();
    };
    const cortar = (m: AnalisisFallido["motivo"]): void => {
      motivo ??= m;
      hijo.kill("SIGKILL");
    };
    const plazo = setTimeout(() => cortar("plazo"), plazoMs);
    // un error de este tipo que nadie escuche tumbaría al servidor entero
    hijo.on("error", () => {
      cortar("no_arranco");
      terminar(() => rechazar(new AnalisisFallido("no_arranco")));
    });
    hijo.stdout.on("error", () => cortar("memoria_o_error"));
    hijo.stderr.on("error", () => {});
    hijo.stdout.on("data", (parte: Buffer) => {
      bytes += parte.length;
      if (bytes > MAX_BYTES_DE_SALIDA) cortar("salida_enorme");
      else salida.push(parte);
    });
    // lo que escriba por el error se descarta: puede traer pedazos del correo
    hijo.stderr.resume();
    hijo.stdin.on("error", () => {});
    hijo.on("close", (codigo) =>
      terminar(() => {
        if (motivo) return rechazar(new AnalisisFallido(motivo));
        // 3: el lector no pudo con el mensaje (por ejemplo, más de mil partes); otra cosa: se quedó sin memoria o murió
        if (codigo !== 0) return rechazar(new AnalisisFallido(codigo === 3 ? "ilegible" : "memoria_o_error"));
        try {
          resolver(validar(JSON.parse(Buffer.concat(salida).toString("utf8"))));
        } catch (error) {
          rechazar(error instanceof AnalisisFallido ? error : new AnalisisFallido("salida_invalida"));
        }
      }),
    );
    hijo.stdin.end(crudo);
  });
}
