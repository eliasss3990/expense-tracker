export interface Configuracion {
  readonly puerto: number;
  readonly carpetaDeDatos: string;
  readonly nivelDeLog: string;
}

const NIVELES = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

/** Lee la configuración del entorno; si algo no sirve, falla al arrancar con un mensaje claro. */
export function leerConfiguracion(entorno: Readonly<Record<string, string | undefined>>): Configuracion {
  const carpetaDeDatos = (entorno["DATA_DIR"] ?? "").trim();
  if (carpetaDeDatos === "") throw new Error("falta DATA_DIR (la carpeta de los datos)");

  const textoDelPuerto = (entorno["PORT"] ?? "8096").trim();
  const puerto = /^\d+$/.test(textoDelPuerto) ? Number(textoDelPuerto) : 0;
  if (puerto < 1 || puerto > 65535) throw new Error("PORT tiene que ser un número entre 1 y 65535");

  // vacío = no definido (un compose con `${LOG_LEVEL:-}` lo deja así); mayúsculas y minúsculas valen igual
  const nivelDeLog = (entorno["LOG_LEVEL"] ?? "").trim().toLowerCase() || "info";
  if (!NIVELES.includes(nivelDeLog)) throw new Error(`LOG_LEVEL tiene que ser uno de: ${NIVELES.join(", ")}`);

  return { puerto, carpetaDeDatos, nivelDeLog };
}
