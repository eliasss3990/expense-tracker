export interface Cabecera {
  /** En minúsculas. */
  readonly nombre: string;
  /** El valor con las continuaciones unidas. */
  readonly valor: string;
  /** Las líneas tal como vinieron, con su fin de línea. */
  readonly crudo: string;
}

const MAX_BYTES_DE_CABECERAS = 256 * 1024;

export interface Mensaje {
  readonly cabeceras: readonly Cabecera[];
  /** Desde la línea vacía inclusive. */
  readonly resto: Buffer;
}

/** `undefined` si no tiene la forma de un correo: cabeceras con fin de línea CRLF, línea vacía y cuerpo. */
export function partirMensaje(crudo: Buffer): Mensaje | undefined {
  const fin = crudo.indexOf("\r\n\r\n");
  if (fin < 0 || fin > MAX_BYTES_DE_CABECERAS) return undefined;
  // latin1 conserva cada byte: las líneas se vuelven a escribir idénticas
  const lineas = crudo.subarray(0, fin + 2).toString("latin1").split("\r\n").slice(0, -1);
  const cabeceras: { nombre: string; valor: string; crudo: string }[] = [];
  for (const linea of lineas) {
    // un salto suelto podría leerse como otra cabecera por quien venga después
    if (linea.includes("\n") || linea.includes("\r")) return undefined;
    const anterior = cabeceras.at(-1);
    if (/^[ \t]/.test(linea)) {
      if (!anterior) return undefined;
      anterior.valor += linea;
      anterior.crudo += `${linea}\r\n`;
      continue;
    }
    const partes = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(linea);
    if (!partes) return undefined;
    cabeceras.push({ nombre: partes[1]!.toLowerCase(), valor: partes[2]!, crudo: `${linea}\r\n` });
  }
  return { cabeceras, resto: crudo.subarray(fin + 2) };
}
