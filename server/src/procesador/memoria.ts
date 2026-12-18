import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Caida } from "../ia/reintentos.js";

/** Lo que el procesador necesita recordar entre arranques: sin esto, reiniciar borra los intentos y el reloj de las 24 horas. */
export interface Estado {
  intentos: Record<string, { n: number; noAntes: number }>;
  /** Desde cuándo el DNS no responde por ese correo. */
  dns: Record<string, number>;
  /** Desde cuándo el disco o la base fallan con ese correo. */
  entorno: Record<string, number>;
  caida: Caida | undefined;
  esperarHasta: number;
  detenida: boolean;
  /** El que se estaba procesando: si el proceso murió ahí, se le cuenta un intento al volver. */
  enCurso: string | undefined;
  /** Los que estaban en curso cuando el proceso murió y todavía no se contaron. */
  interrumpidos: string[];
}

export interface Memoria {
  cargar(): Estado;
  guardar(estado: Estado): void;
}

export const estadoVacio = (): Estado => ({ intentos: {}, dns: {}, entorno: {}, caida: undefined, esperarHasta: 0, detenida: false, enCurso: undefined, interrumpidos: [] });

export function memoriaVolatil(): Memoria {
  let actual = estadoVacio();
  return {
    cargar: () => structuredClone(actual),
    guardar: (e) => {
      actual = structuredClone(e);
    },
  };
}

const esObjeto = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const numero = (v: unknown, por: number): number => (typeof v === "number" && Number.isFinite(v) ? v : por);

/** Cada campo que no tiene la forma esperada vuelve a su valor inicial. */
function validar(leido: unknown): Estado {
  const base = estadoVacio();
  if (!esObjeto(leido)) return base;
  const intentos = esObjeto(leido["intentos"]) ? Object.entries(leido["intentos"]).flatMap(([id, v]) => (esObjeto(v) ? [[id, { n: numero(v["n"], 0), noAntes: numero(v["noAntes"], 0) }] as const] : [])) : [];
  const tiempos = (v: unknown) => (esObjeto(v) ? Object.fromEntries(Object.entries(v).flatMap(([id, t]) => (typeof t === "number" && Number.isFinite(t) ? [[id, t]] : []))) : {});
  const caida = esObjeto(leido["caida"]) ? { desde: numero(leido["caida"]["desde"], 0), fallos: numero(leido["caida"]["fallos"], 0), proximo: numero(leido["caida"]["proximo"], 0), ...(typeof leido["caida"]["sinCupoDesde"] === "number" && { sinCupoDesde: leido["caida"]["sinCupoDesde"] }) } : undefined;
  return {
    intentos: Object.fromEntries(intentos),
    dns: tiempos(leido["dns"]),
    entorno: tiempos(leido["entorno"]),
    caida,
    esperarHasta: numero(leido["esperarHasta"], 0),
    detenida: leido["detenida"] === true,
    enCurso: typeof leido["enCurso"] === "string" ? leido["enCurso"] : undefined,
    interrumpidos: Array.isArray(leido["interrumpidos"]) ? leido["interrumpidos"].filter((x): x is string => typeof x === "string") : [],
  };
}

/** Un archivo chico, escrito entero y renombrado: o está el anterior o el nuevo. */
export function memoriaEnDisco(ruta: string): Memoria {
  return {
    cargar() {
      let texto: string;
      try {
        texto = readFileSync(ruta, "utf8");
      } catch (error) {
        // sin archivo se arranca de cero; cualquier otra cosa (permisos, descriptores) no: sobrescribirlo borraría lo que había
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return estadoVacio();
        throw error;
      }
      try {
        return validar(JSON.parse(texto));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // dañado: se guarda aparte para poder mirarlo, y se arranca de cero
        renameSync(ruta, `${ruta}.corrupto`);
        return estadoVacio();
      }
    },
    guardar(estado) {
      const temporal = `${ruta}.tmp`;
      const archivo = openSync(temporal, "w", 0o600);
      try {
        writeSync(archivo, JSON.stringify(estado));
        fsyncSync(archivo);
      } finally {
        closeSync(archivo);
      }
      renameSync(temporal, ruta);
      // el renombrado también tiene que llegar a disco
      const carpeta = openSync(dirname(ruta), "r");
      try {
        fsyncSync(carpeta);
      } finally {
        closeSync(carpeta);
      }
    },
  };
}
