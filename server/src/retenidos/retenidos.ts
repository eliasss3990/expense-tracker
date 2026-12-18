/**
 * Los correos que no se registraron (sospechosos y descartados), para que se puedan ver y recuperar. Se guardan
 * cifrados; se borran a los 30 días de que el titular pudo verlos, no de que llegaron.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Sobre } from "../cola/colaDeCorreos.js";
import { enTransaccion } from "../buzon/base.js";
import { Cifrador } from "./cifrador.js";

export const DIAS_DE_RETENCION = 30;
const DIA_MS = 24 * 60 * 60 * 1000;
/** Tope por usuario, en cantidad y en bytes. Lo que no entra no se pierde: queda en la cola esperando lugar. */
export const MAX_RETENIDOS = 5000;
export const MAX_BYTES_POR_USUARIO = 500 * 1024 * 1024;
/** Un correo más grande se guarda cortado, y no se puede recuperar. */
export const MAX_BYTES_POR_RETENIDO = 2 * 1024 * 1024;
export const MAX_POR_PAGINA = 200;

export type TipoDeRetenido = "sospechoso" | "descartado";

export interface RetenidoAGuardar {
  readonly id: string;
  readonly usuario: string;
  readonly tipo: TipoDeRetenido;
  readonly motivos: readonly string[];
  readonly sobre: Sobre;
  readonly contenido: Buffer;
}

export interface ResumenDeRetenido {
  readonly id: string;
  readonly tipo: TipoDeRetenido;
  readonly motivos: readonly string[];
  readonly recibido: number;
  readonly remitente: string;
  readonly asunto: string;
  /** Era más grande de lo que se guarda: se puede ver de quién es, no recuperar. */
  readonly truncado: boolean;
}

/** Desde dónde sigue la lista: no se corre si entre página y página se borra o llega algo. */
export interface Cursor {
  readonly recibido: number;
  readonly id: string;
}

export interface Pagina {
  readonly retenidos: readonly ResumenDeRetenido[];
  /** `undefined` si no hay más. */
  readonly siguiente: Cursor | undefined;
  /** Los que no se pudieron leer (datos tocados o dañados): no tapan a los demás, pero se cuentan. */
  readonly ilegibles: number;
}

interface Contenido {
  readonly sobre: Sobre;
  readonly correo: string;
}

interface Etiqueta {
  readonly remitente: string;
  readonly asunto: string;
  readonly truncado: boolean;
}

/** Lo que va autenticado junto al cifrado: no se puede pasar a otra fila ni cambiar su tipo o motivos. */
const contexto = (usuario: string, id: string, tipo: string, motivos: string, parte: string): string => JSON.stringify([parte, usuario, id, tipo, motivos]);

/** Falta lugar para este usuario: no es culpa del correo, y no es el disco (por eso no lleva un código de errno). */
export class RetenidosLlenos extends Error {
  readonly delEntorno = true;
  override name = "RetenidosLlenos";
}

/** La clave no abre lo guardado: configuración mal puesta, no una fila dañada. */
export class ClaveNoSirve extends Error {
  override name = "ClaveNoSirve";
}

export class Retenidos {
  constructor(
    private readonly db: DatabaseSync,
    private readonly cifrador: Cifrador,
  ) {}

  /** Repetir el mismo no hace nada. */
  guardar(r: RetenidoAGuardar, ahora: number): void {
    enTransaccion(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM retenido WHERE usuario = ? AND id = ?").get(r.usuario, r.id)) return;
      const truncado = r.contenido.length > MAX_BYTES_POR_RETENIDO;
      const correo = truncado ? r.contenido.subarray(0, MAX_BYTES_POR_RETENIDO) : r.contenido;
      const motivos = JSON.stringify(r.motivos);
      const contenido: Contenido = { sobre: r.sobre, correo: correo.toString("base64") };
      const cifrado = this.cifrador.cifrar(Buffer.from(JSON.stringify(contenido), "utf8"), contexto(r.usuario, r.id, r.tipo, motivos, "correo"));
      const etiqueta = this.cifrador.cifrar(Buffer.from(JSON.stringify({ ...cabeceras(correo), truncado } satisfies Etiqueta), "utf8"), contexto(r.usuario, r.id, r.tipo, motivos, "etiqueta"));
      const tamano = cifrado.length + etiqueta.length;
      const uso = this.db.prepare("SELECT count(*) AS n, coalesce(sum(tamano), 0) AS bytes FROM retenido WHERE usuario = ?").get(r.usuario) as { n: number; bytes: number };
      if ((uso.n >= MAX_RETENIDOS || uso.bytes + tamano > MAX_BYTES_POR_USUARIO) && !this.liberar(r.usuario, ahora, tamano)) {
        throw new RetenidosLlenos("hay demasiados correos retenidos");
      }
      this.db.prepare("INSERT INTO retenido (usuario, id, tipo, motivos, recibido, visto, tamano, etiqueta, cifrado) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)").run(r.usuario, r.id, r.tipo, motivos, r.sobre.recibido, tamano, etiqueta, cifrado);
    });
  }

  /**
   * Una página, lo más nuevo primero. Solo lo que se devuelve cuenta como visto: desde ahí corren los 30 días
   * (se cuenta que se devolvió, no que la app lo recibió). Si la clave no abre nada de lo que hay, falla en
   * vez de mostrar una lista vacía.
   */
  listar(usuario: string, tipo: TipoDeRetenido | undefined, ahora: number, despues?: Cursor, limite = 100): Pagina {
    const cuantos = Math.min(Math.max(Math.trunc(limite) || 1, 1), MAX_POR_PAGINA);
    const condiciones = ["usuario = ?", ...(tipo === undefined ? [] : ["tipo = ?"]), ...(despues === undefined ? [] : ["(recibido < ? OR (recibido = ? AND id > ?))"])];
    const filas = this.db
      .prepare(`SELECT id, tipo, motivos, recibido, visto, etiqueta FROM retenido WHERE ${condiciones.join(" AND ")} ORDER BY recibido DESC, id LIMIT ?`)
      .all(...[usuario, ...(tipo === undefined ? [] : [tipo]), ...(despues === undefined ? [] : [despues.recibido, despues.recibido, despues.id]), cuantos + 1]) as { id: string; tipo: TipoDeRetenido; motivos: string; recibido: number; visto: number | null; etiqueta: Uint8Array }[];
    const pagina = filas.slice(0, cuantos);
    const retenidos: ResumenDeRetenido[] = [];
    const rotas: string[] = [];
    for (const f of pagina) {
      try {
        const e = JSON.parse(this.cifrador.descifrar(Buffer.from(f.etiqueta), contexto(usuario, f.id, f.tipo, f.motivos, "etiqueta")).toString("utf8")) as Etiqueta;
        retenidos.push({ id: f.id, tipo: f.tipo, motivos: JSON.parse(f.motivos) as string[], recibido: f.recibido, ...e });
      } catch {
        rotas.push(f.id);
      }
    }
    // una página entera ilegible puede ser la clave mal puesta, o solo filas dañadas: se prueba con otras
    if (retenidos.length === 0 && rotas.length > 0 && !this.algunaSeAbre(usuario, rotas)) throw new ClaveNoSirve("ninguno de los correos retenidos se puede descifrar: revisar la clave");
    const sinVer = pagina.filter((f) => f.visto === null).map((f) => f.id);
    // lo ya visto no se vuelve a escribir: listar seguido no tiene que tomar el candado
    if (sinVer.length > 0) {
      enTransaccion(this.db, () => {
        const marca = this.db.prepare("UPDATE retenido SET visto = ? WHERE usuario = ? AND id = ? AND visto IS NULL");
        // las dañadas, con la clave buena, también vencen: si no, ocuparían lugar para siempre
        for (const id of sinVer) marca.run(ahora, usuario, id);
      });
    }
    const ultima = pagina.at(-1);
    return { retenidos, ilegibles: rotas.length, siguiente: filas.length > cuantos && ultima ? { recibido: ultima.recibido, id: ultima.id } : undefined };
  }

  /** Si alguna de las otras filas del usuario se abre con esta clave. */
  private algunaSeAbre(usuario: string, salvo: readonly string[]): boolean {
    const otras = this.db.prepare("SELECT id, tipo, motivos, etiqueta FROM retenido WHERE usuario = ? ORDER BY recibido DESC, id LIMIT 50").all(usuario) as { id: string; tipo: string; motivos: string; etiqueta: Uint8Array }[];
    return otras.some((f) => {
      if (salvo.includes(f.id)) return false;
      try {
        this.cifrador.descifrar(Buffer.from(f.etiqueta), contexto(usuario, f.id, f.tipo, f.motivos, "etiqueta"));
        return true;
      } catch {
        return false;
      }
    });
  }

  /** El correo entero, sin borrarlo: recién cuando lo recuperado está a salvo se llama a `borrar`. */
  leer(usuario: string, id: string): { sobre: Sobre; contenido: Buffer; truncado: boolean } | undefined {
    const f = this.db.prepare("SELECT tipo, motivos, etiqueta, cifrado FROM retenido WHERE usuario = ? AND id = ?").get(usuario, id) as { tipo: string; motivos: string; etiqueta: Uint8Array; cifrado: Uint8Array } | undefined;
    if (!f) return undefined;
    try {
      const { sobre, correo } = JSON.parse(this.cifrador.descifrar(Buffer.from(f.cifrado), contexto(usuario, id, f.tipo, f.motivos, "correo")).toString("utf8")) as Contenido;
      const { truncado } = JSON.parse(this.cifrador.descifrar(Buffer.from(f.etiqueta), contexto(usuario, id, f.tipo, f.motivos, "etiqueta")).toString("utf8")) as Etiqueta;
      return { sobre, contenido: Buffer.from(correo, "base64"), truncado };
    } catch {
      throw new ClaveNoSirve("no se puede descifrar este correo: la clave no es la que lo guardó, o fue alterado");
    }
  }

  borrar(usuario: string, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM retenido WHERE usuario = ? AND id = ?").run(usuario, id).changes) > 0;
  }

  /** Borra lo que ya se pudo ver hace más de 30 días. Devuelve cuántos. */
  purgar(ahora: number): number {
    return Number(this.db.prepare("DELETE FROM retenido WHERE visto IS NOT NULL AND visto <= ?").run(ahora - DIAS_DE_RETENCION * DIA_MS).changes);
  }

  /** Hace lugar con lo que ya cumplió sus 30 días y, si hace falta, con descartados que nunca se miraron. */
  private liberar(usuario: string, ahora: number, necesita: number): boolean {
    const limite = ahora - DIAS_DE_RETENCION * DIA_MS;
    // primero lo que ya cumplió su plazo; si no alcanza, lo descartado (de fuentes bloqueadas) que nunca se miró,
    // lo más viejo primero. Un sospechoso sin ver no se toca: puede ser un gasto de verdad
    const viejos = this.db
      .prepare("SELECT id, tamano FROM (SELECT id, tamano, 0 AS grupo, visto AS orden FROM retenido WHERE usuario = ?1 AND visto IS NOT NULL AND visto <= ?2 UNION ALL SELECT id, tamano, 1, recibido FROM retenido WHERE usuario = ?1 AND visto IS NULL AND tipo = 'descartado') ORDER BY grupo, orden")
      .all(usuario, limite) as { id: string; tamano: number }[];
    const uso = this.db.prepare("SELECT count(*) AS n, coalesce(sum(tamano), 0) AS bytes FROM retenido WHERE usuario = ?").get(usuario) as { n: number; bytes: number };
    let { n, bytes } = uso;
    const borrar = this.db.prepare("DELETE FROM retenido WHERE usuario = ? AND id = ?");
    for (const v of viejos) {
      if (n < MAX_RETENIDOS && bytes + necesita <= MAX_BYTES_POR_USUARIO) break;
      borrar.run(usuario, v.id);
      n -= 1;
      bytes -= v.tamano;
    }
    return n < MAX_RETENIDOS && bytes + necesita <= MAX_BYTES_POR_USUARIO;
  }
}

/** Remitente y asunto como los dice el correo, ya decodificados. Solo de las cabeceras, y la primera de cada una. */
function cabeceras(correo: Buffer): { remitente: string; asunto: string } {
  const bytes = correo.subarray(0, 256 * 1024);
  const texto = bytes.toString("latin1");
  const fin = /\r?\n\r?\n/.exec(texto);
  const cabecera = (fin ? texto.slice(0, fin.index) : texto.split(/\r?\n/, 200).join("\n")).replace(/\r?\n[ \t]+/g, " ");
  const valor = (nombre: string): string => new RegExp(`^${nombre}:[ \\t]*(.*)$`, "im").exec(cabecera)?.[1]?.trim() ?? "";
  return { remitente: presentable(valor("from")), asunto: presentable(valor("subject")) };
}

/** Palabras codificadas (=?utf-8?B?...?=) y UTF-8 directo; si no es UTF-8, se lee como latin1. */
function decodificar(crudo: string): string {
  const bytes = Buffer.from(crudo, "latin1");
  let texto: string;
  try {
    texto = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    texto = crudo;
  }
  return texto.replace(/=\?([\w-]{1,40})\?([bq])\?([^?]{0,2000})\?=/gi, (_todo, juego: string, forma: string, dato: string) => {
    try {
      const contenido = forma.toLowerCase() === "b" ? Buffer.from(dato, "base64") : Buffer.from(dato.replaceAll("_", " ").replace(/=([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16))), "latin1");
      return new TextDecoder(juego, { fatal: false }).decode(contenido);
    } catch {
      return dato;
    }
  });
}

/** Sin caracteres de control (se muestra en la app y podrían imitar otra cosa), y acotado después de decodificar. */
const presentable = (crudo: string): string => decodificar(crudo).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 300);
