import { access, constants, stat } from "node:fs/promises";

/** Falla al arrancar, y no más tarde, si la carpeta no existe o no se puede escribir en ella. */
export async function verificarCarpetaDeDatos(ruta: string): Promise<void> {
  const info = await stat(ruta).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw new Error(`no se puede leer DATA_DIR (${error.code ?? "error"}): ${ruta}`);
  });
  if (info === undefined) throw new Error(`DATA_DIR no existe: ${ruta}`);
  if (!info.isDirectory()) throw new Error(`DATA_DIR no es una carpeta: ${ruta}`);
  await access(ruta, constants.W_OK | constants.X_OK).catch(() => {
    throw new Error(`no se puede escribir en DATA_DIR (hace falta permiso de escritura y de acceso): ${ruta}`);
  });
}
