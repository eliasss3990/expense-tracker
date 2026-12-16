import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, lstat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Sobre {
  readonly de: string;
  readonly para: string;
  readonly ip: string;
  /** Cuándo llegó, en milisegundos. */
  readonly recibido: number;
}

export interface CorreoEnCola {
  readonly sobre: Sobre;
  readonly contenido: Buffer;
}

export interface LimitesDeCola {
  readonly maxCorreos: number;
  readonly maxBytes: number;
  readonly maxBytesPorCorreo: number;
}

export class ColaLlena extends Error {
  override name = "ColaLlena";
}
export class CorreoMuyGrande extends Error {
  override name = "CorreoMuyGrande";
}
/** Un archivo de la cola que no se puede leer como correo: se aparta, no se reintenta. */
export class CorreoIlegible extends Error {
  override name = "CorreoIlegible";
}

const SUFIJO = ".correo";
const TEMPORAL = ".tmp-";
const APARTADOS = "ilegibles";
const NOMBRE = /^\d{15}-[0-9a-f-]{36}\.correo$/;
/** La primera línea es el sobre; nunca es larga. */
const MAX_BYTES_DEL_SOBRE = 4096;
/** El momento de llegada va en el nombre con 15 cifras. */
const MAX_RECIBIDO = 999_999_999_999_999;
/**
 * Errores al abrir que significan que lo que hay no es un correo. La falta de permiso no está: suele ser
 * un despliegue mal hecho (receptor y servidor con distinto usuario) y apartaría todos los correos buenos.
 */
const NO_ES_UN_CORREO = new Set(["ELOOP", "ENXIO", "ENODEV"]);
/** Tope fijo de lectura: el del receptor puede bajar o diferir, y lo ya aceptado se tiene que poder leer. */
const MAX_BYTES_ADMISIBLES = 30 * 1024 * 1024;
const BLOQUE_DE_LECTURA = 64 * 1024;

/**
 * Cola en disco entre el receptor y el servidor. Un correo está entero o no está:
 * se escribe en un temporal, se fuerza a disco y recién entonces se renombra.
 */
export class ColaDeCorreos {
  /** Las escrituras van de a una: así los topes no se pueden pasar entre medio. */
  private turno: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly carpeta: string,
    private readonly limites: LimitesDeCola,
  ) {
    if (limites.maxBytesPorCorreo > MAX_BYTES_ADMISIBLES) throw new RangeError("el tope por correo es demasiado grande");
  }

  /** Crea la carpeta y borra temporales de una escritura cortada. Solo lo llama quien escribe. */
  async preparar(): Promise<void> {
    const creada = await mkdir(this.carpeta, { recursive: true, mode: 0o700 });
    // cada carpeta nueva tiene que quedar anotada en su padre, o un corte de luz se la lleva
    const hasta = dirname(creada ?? this.carpeta);
    for (let padre = dirname(this.carpeta); ; padre = dirname(padre)) {
      await forzarCarpeta(padre);
      if (padre === hasta || padre === dirname(padre)) break;
    }
    for (const nombre of await readdir(this.carpeta)) {
      if (nombre.startsWith(TEMPORAL)) await rm(join(this.carpeta, nombre), { recursive: true, force: true });
    }
  }

  /**
   * Si falla, el correo no queda en la cola, pero quien lee pudo haberlo visto un instante: la entrega es
   * «al menos una vez» y quien procesa descarta repetidos.
   */
  async guardar(sobre: Sobre, contenido: Buffer): Promise<string> {
    if (!Number.isSafeInteger(sobre.recibido) || sobre.recibido < 0 || sobre.recibido > MAX_RECIBIDO) {
      throw new TypeError("el momento de llegada no es válido");
    }
    const cabecera = Buffer.from(`${JSON.stringify(sobre)}\n`, "utf8");
    if (contenido.length > this.limites.maxBytesPorCorreo || cabecera.length > MAX_BYTES_DEL_SOBRE) {
      throw new CorreoMuyGrande("el correo supera el tamaño permitido");
    }
    const escritura = this.turno.then(async () => {
      const uso = await this.uso();
      if (uso.correos + 1 > this.limites.maxCorreos || uso.bytes + cabecera.length + contenido.length > this.limites.maxBytes) {
        throw new ColaLlena("la cola está llena");
      }
      return await this.escribir(cabecera, contenido, sobre.recibido);
    });
    this.turno = escritura.catch(() => {});
    return await escritura;
  }

  /** Los correos pendientes, del más viejo al más nuevo. */
  async listar(): Promise<string[]> {
    // quien lee puede arrancar antes que quien crea la carpeta
    const nombres = (await readdir(this.carpeta).catch(siNoExiste)) ?? [];
    return nombres.filter((n) => NOMBRE.test(n)).sort();
  }

  async leer(id: string): Promise<CorreoEnCola> {
    const ruta = this.ruta(id);
    // la carpeta la escribe otro proceso: no se siguen enlaces ni se lee nada que no sea un archivo común
    const archivo = await open(ruta, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      if (NO_ES_UN_CORREO.has(error.code ?? "")) throw new CorreoIlegible(`no se puede abrir (${error.code})`);
      throw error;
    });
    try {
      if (!(await archivo.stat()).isFile()) throw new CorreoIlegible("no es un archivo");
      const todo = await leerHasta(archivo, MAX_BYTES_ADMISIBLES + MAX_BYTES_DEL_SOBRE);
      const fin = todo.indexOf(0x0a);
      if (fin < 0 || fin >= MAX_BYTES_DEL_SOBRE) throw new CorreoIlegible("no tiene sobre");
      const contenido = todo.subarray(fin + 1);
      if (contenido.length > MAX_BYTES_ADMISIBLES) throw new CorreoIlegible("es más grande que lo permitido");
      return { sobre: leerSobre(todo.subarray(0, fin)), contenido };
    } finally {
      await archivo.close();
    }
  }

  async borrar(id: string): Promise<void> {
    await rm(this.ruta(id), { force: true });
  }

  /**
   * Saca de la cola un archivo ilegible, sin perderlo. Protege contra lo que ya esté puesto en el lugar de
   * «ilegibles»; no contra quien escribe la carpeta y la cambie justo durante esta operación.
   */
  async apartar(id: string): Promise<void> {
    const origen = this.ruta(id);
    const destino = join(this.carpeta, APARTADOS);
    const actual = await lstat(destino).catch(siNoExiste);
    if (actual && !actual.isDirectory()) await rm(destino, { force: true });
    await mkdir(destino, { recursive: true, mode: 0o700 });
    await rename(origen, join(destino, id)).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return;
      // ya hay algo con ese nombre que no se puede reemplazar: va con otro, que también cuenta para los topes
      if (!["EISDIR", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
      await rename(origen, join(destino, `${id.slice(0, 15)}-${randomUUID()}${SUFIJO}`));
    });
  }

  private ruta(id: string): string {
    if (!NOMBRE.test(id)) throw new CorreoIlegible("nombre de correo inválido");
    return join(this.carpeta, id);
  }

  /** Lo que ocupa la cola, contando también lo apartado. Si no se puede saber, falla: no se acepta a ciegas. */
  private async uso(): Promise<{ correos: number; bytes: number }> {
    let correos = 0;
    let bytes = 0;
    const sumar = async (carpeta: string): Promise<void> => {
      for (const nombre of (await readdir(carpeta)).filter((n) => NOMBRE.test(n))) {
        // puede haberse borrado mientras se contaba
        const info = await lstat(join(carpeta, nombre)).catch(siNoExiste);
        if (!info) continue;
        correos++;
        bytes += info.size;
      }
    };
    // primero la cola y después lo apartado: algo que se mueva en el medio se cuenta de más, nunca de menos
    await sumar(this.carpeta);
    const apartados = join(this.carpeta, APARTADOS);
    if ((await lstat(apartados).catch(siNoExiste))?.isDirectory()) await sumar(apartados);
    return { correos, bytes };
  }

  private async escribir(cabecera: Buffer, contenido: Buffer, recibido: number): Promise<string> {
    const id = `${String(recibido).padStart(15, "0")}-${randomUUID()}${SUFIJO}`;
    const temporal = join(this.carpeta, `${TEMPORAL}${randomUUID()}`);
    try {
      const archivo = await open(temporal, "wx", 0o600);
      try {
        await archivo.writeFile(cabecera);
        await archivo.writeFile(contenido);
        await archivo.sync();
      } finally {
        await archivo.close();
      }
      await rename(temporal, join(this.carpeta, id));
    } catch (error) {
      await rm(temporal, { force: true }).catch(() => {});
      throw error;
    }
    // sin esto, un corte de luz puede deshacer el renombrado
    try {
      await forzarCarpeta(this.carpeta);
    } catch (error) {
      // si se va a contestar que falló, el correo no puede quedar en la cola
      await rm(join(this.carpeta, id), { force: true }).catch(() => {});
      throw error;
    }
    return id;
  }
}

async function forzarCarpeta(ruta: string): Promise<void> {
  const carpeta = await open(ruta, constants.O_RDONLY);
  try {
    await carpeta.sync();
  } finally {
    await carpeta.close();
  }
}

/** Lee el archivo sin pasar nunca del tope, aunque crezca mientras se lee. */
async function leerHasta(archivo: FileHandle, tope: number): Promise<Buffer> {
  const bloques: Buffer[] = [];
  let leidos = 0;
  while (leidos <= tope) {
    const bloque = Buffer.alloc(Math.min(BLOQUE_DE_LECTURA, tope + 1 - leidos));
    const { bytesRead } = await archivo.read(bloque, 0, bloque.length, leidos);
    if (bytesRead === 0) return Buffer.concat(bloques);
    bloques.push(bloque.subarray(0, bytesRead));
    leidos += bytesRead;
  }
  throw new CorreoIlegible("es más grande que lo permitido");
}

function siNoExiste(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT") return undefined;
  throw error;
}

function leerSobre(linea: Buffer): Sobre {
  let datos: unknown;
  try {
    datos = JSON.parse(linea.toString("utf8"));
  } catch {
    throw new CorreoIlegible("el sobre no es JSON");
  }
  const s = datos as Partial<Sobre> | null;
  if (typeof s?.de !== "string" || typeof s.para !== "string" || typeof s.ip !== "string" || !Number.isSafeInteger(s.recibido)) {
    throw new CorreoIlegible("al sobre le faltan datos");
  }
  return { de: s.de, para: s.para, ip: s.ip, recibido: s.recibido as number };
}
