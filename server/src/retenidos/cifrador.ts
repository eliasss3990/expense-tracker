import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const VERSION = 1;
const IV = 12;
const ETIQUETA = 16;
const MIN_CLAVE = 32;
/** Una clave de verdad, no una repetida: al menos esta cantidad de caracteres distintos. */
const MIN_DISTINTOS = 12;

/** AES-256-GCM. El contexto (a quién y a qué pertenece) va autenticado: un texto cifrado no se puede pasar a otra fila. */
export class Cifrador {
  private readonly clave: Buffer;

  constructor(secreto: string) {
    const limpio = secreto.trim();
    if (limpio.length < MIN_CLAVE) throw new Error(`la clave de cifrado tiene que tener al menos ${MIN_CLAVE} caracteres`);
    if (new Set(limpio).size < MIN_DISTINTOS) throw new Error("la clave de cifrado es demasiado repetida: usar una al azar");
    this.clave = Buffer.from(hkdfSync("sha256", secreto.trim(), "expense-tracker/retenidos", "aes-256-gcm", 32));
  }

  cifrar(texto: Buffer, contexto: string): Buffer {
    const iv = randomBytes(IV);
    const cifrador = createCipheriv("aes-256-gcm", this.clave, iv);
    cifrador.setAAD(aad(contexto));
    const cifrado = Buffer.concat([cifrador.update(texto), cifrador.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cifrador.getAuthTag(), cifrado]);
  }

  /** Lanza si no es de esta clave, de este contexto, o fue tocado. */
  descifrar(guardado: Buffer, contexto: string): Buffer {
    if (guardado.length < 1 + IV + ETIQUETA || guardado[0] !== VERSION) throw new Error("no se puede descifrar: formato desconocido");
    const iv = guardado.subarray(1, 1 + IV);
    const etiqueta = guardado.subarray(1 + IV, 1 + IV + ETIQUETA);
    const descifrador = createDecipheriv("aes-256-gcm", this.clave, iv);
    descifrador.setAAD(aad(contexto));
    descifrador.setAuthTag(etiqueta);
    try {
      return Buffer.concat([descifrador.update(guardado.subarray(1 + IV + ETIQUETA)), descifrador.final()]);
    } catch {
      throw new Error("no se puede descifrar: clave o contexto distintos, o datos alterados");
    }
  }
}

/** La versión también va autenticada. */
const aad = (contexto: string): Buffer => Buffer.concat([Buffer.from([VERSION]), Buffer.from(contexto, "utf8")]);
