import { closeSync, constants, fchmodSync, fsyncSync, openSync, readdirSync, renameSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

/** No hay casillas: escribir la lista dejaría al receptor rechazando todo el correo. */
export class ListaDeAliasVacia extends Error {
  override name = "ListaDeAliasVacia";
}

/**
 * Escribe la lista que lee el receptor: temporal propio, a disco y renombrado, con salto al final. Nunca la deja
 * vacía. Quien llama la escribe dentro de la transacción de la base, así dos comandos no se turnan mal.
 */
export function escribirListaDeAlias(ruta: string, direcciones: readonly string[]): void {
  if (direcciones.length === 0) throw new ListaDeAliasVacia("no hay casillas que escribir");
  if (direcciones.some((d) => /[\s#]/.test(d) || d.length > 320)) throw new Error("una dirección no se puede escribir en la lista");
  limpiarTemporalesViejos(ruta);
  // nombre propio y creado nuevo: no se sigue un enlace ni se pisa el temporal de otro
  const temporal = `${ruta}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const archivo = openSync(temporal, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    const datos = Buffer.from(`${direcciones.join("\n")}\n`);
    for (let escrito = 0; escrito < datos.length; ) escrito += writeSync(archivo, datos, escrito);
    // con otra máscara el archivo saldría ilegible para el receptor, que corre con otro usuario
    fchmodSync(archivo, 0o644);
    fsyncSync(archivo);
  } catch (error) {
    closeSync(archivo);
    rmSync(temporal, { force: true });
    throw error;
  }
  closeSync(archivo);
  try {
    renameSync(temporal, ruta);
  } catch (error) {
    rmSync(temporal, { force: true });
    throw error;
  }
  // ya está en su lugar: que no se llegue a asentar la carpeta no puede hacer fallar el alta
  try {
    const carpeta = openSync(dirname(ruta), "r");
    try {
      fsyncSync(carpeta);
    } finally {
      closeSync(carpeta);
    }
  } catch {
    // el siguiente cambio de la lista lo vuelve a intentar
  }
}

const UNA_HORA_MS = 60 * 60 * 1000;

/** Lo que dejó un corte entre crear el temporal y renombrarlo. Solo los de esta lista y con más de una hora. */
function limpiarTemporalesViejos(ruta: string): void {
  const carpeta = dirname(ruta);
  const prefijo = `${basename(ruta)}.`;
  try {
    for (const nombre of readdirSync(carpeta)) {
      if (!nombre.startsWith(prefijo) || !nombre.endsWith(".tmp")) continue;
      const completo = join(carpeta, nombre);
      if (Date.now() - statSync(completo).mtimeMs > UNA_HORA_MS) rmSync(completo, { force: true });
    }
  } catch {
    // limpiar es de cortesía
  }
}

/** Las casillas que ya están en el archivo; vacío si no existe o no se puede leer. */
export function casillasEscritas(ruta: string): string[] {
  try {
    return readFileSync(ruta, "utf8").split("\n").map((l) => l.trim().toLowerCase()).filter((l) => l !== "" && !l.startsWith("#"));
  } catch {
    return [];
  }
}
