import type { FileHandle } from "node:fs/promises";

const BLOQUE = 64 * 1024;

/** Lee el archivo sin pasar nunca del tope, aunque crezca mientras se lee. `undefined` si es más grande. */
export async function leerHasta(archivo: FileHandle, tope: number): Promise<Buffer | undefined> {
  const bloques: Buffer[] = [];
  let leidos = 0;
  while (leidos <= tope) {
    const bloque = Buffer.alloc(Math.min(BLOQUE, tope + 1 - leidos));
    const { bytesRead } = await archivo.read(bloque, 0, bloque.length, leidos);
    if (bytesRead === 0) return Buffer.concat(bloques);
    bloques.push(bloque.subarray(0, bytesRead));
    leidos += bytesRead;
  }
  return undefined;
}
