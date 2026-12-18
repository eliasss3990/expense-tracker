/**
 * Lo que la app viene a buscar. Cada operación se calcula sobre todos sus avisos y recibe una versión nueva
 * solo cuando cambia; la app pide "desde la versión N" y confirma hasta dónde guardó.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolver, type AvisoDeOperacion, type Operacion } from "../decision/operacion.js";
import { ES_ANULACION, type Direccion, type Motivo } from "../decision/tabla.js";
import { agrupar, type Grupo } from "./agrupar.js";
import { enTransaccion } from "./base.js";

export const MAX_POR_ENTREGA = 500;

export interface AvisoRecibido {
  readonly fuente: string;
  /** Número de operación o pedido; sin él, cada aviso es su propia operación. */
  readonly numero: string | null;
  /** Identifica el contenido del correo: el mismo dos veces no cuenta dos. */
  readonly huella: string;
  readonly aviso: AvisoDeOperacion;
  readonly tipo: string;
  readonly direccion: Direccion | null;
  readonly categoria: string | null;
  readonly motivos: readonly Motivo[];
  readonly verificado: boolean;
}

export interface Movimiento extends Omit<Operacion, "resolucion" | "fecha"> {
  readonly id: string;
  readonly version: number;
  readonly decision: Operacion["resolucion"];
  readonly fecha: string | null;
  readonly fuente: string;
  readonly operacion: string | null;
  readonly tipo: string;
  readonly direccion: Direccion | null;
  readonly categoria: string | null;
  readonly motivos: readonly Motivo[];
  readonly verificado: boolean;
}

export interface Entrega {
  readonly epoca: string;
  /** Hasta qué versión llega esta entrega; es lo que se confirma. */
  readonly hasta: number;
  readonly hayMas: boolean;
  readonly movimientos: readonly Movimiento[];
}

interface Guardado extends Omit<AvisoRecibido, "aviso"> {
  readonly aviso: Omit<AvisoDeOperacion, "fecha"> & { readonly fecha: string | null };
}

export class Buzon {
  constructor(private readonly db: DatabaseSync) {}

  /** `false` si ese correo ya se había guardado. */
  guardar(usuario: string, recibido: AvisoRecibido): boolean {
    return enTransaccion(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM aviso WHERE usuario = ? AND huella = ?").get(usuario, recibido.huella)) return false;
      const numero = recibido.numero?.trim() || null;
      const fecha = recibido.aviso.fecha;
      const guardado: Guardado = {
        ...recibido,
        numero,
        aviso: { ...recibido.aviso, fecha: fecha && !Number.isNaN(fecha.getTime()) ? fecha.toISOString() : null },
      };
      const operacion = numero === null ? null : JSON.stringify([recibido.fuente, numero]);
      // sin número el aviso es su propio movimiento; con número el lugar lo decide el reparto
      const id = idDe([usuario, "correo", recibido.huella]);
      this.db.prepare("INSERT INTO aviso (usuario, huella, movimiento, operacion, datos) VALUES (?, ?, ?, ?, ?)").run(usuario, recibido.huella, id, operacion, JSON.stringify(guardado));
      if (operacion === null) this.recalcular(usuario, id, { avisos: [guardado], repetido: false, dudoso: false });
      else this.repartir(usuario, operacion);
      return true;
    });
  }

  /**
   * Vuelve a repartir todos los avisos de un número. Cada grupo conserva el movimiento que ya tenía alguno de
   * los suyos; el que se queda sin avisos sale como no contado, porque la app pudo haberlo bajado.
   */
  private repartir(usuario: string, operacion: string): void {
    const filas = this.db.prepare("SELECT huella, movimiento, datos FROM aviso WHERE usuario = ? AND operacion = ? ORDER BY huella").all(usuario, operacion) as { huella: string; movimiento: string; datos: string }[];
    const anterior = new Map(filas.map((f) => [f.huella, f.movimiento]));
    // con movimiento propio: recién llegado, todavía sin reparto
    const publicados = new Set(filas.map((f) => f.movimiento).filter((id) => this.movimientoGuardado(usuario, id) !== undefined));
    const grupos = agrupar(filas.map((f) => JSON.parse(f.datos) as Guardado));
    const ids = this.repartirIds(usuario, grupos, anterior, publicados);
    // el que ya se publicó como gasto sigue siendo el que cuenta, aunque llegue después otro más viejo
    const yaCuenta = grupos.findIndex((_g, i) => this.decisionPublicada(usuario, ids[i] as string) === "gasto");
    if (yaCuenta >= 0) grupos.forEach((g, i) => (g.repetido = g.avisos.some((a) => !ES_ANULACION[a.aviso.estado]) && i !== yaCuenta));
    const usados = new Set(ids);
    grupos.forEach((grupo, i) => {
      const id = ids[i] as string;
      for (const a of grupo.avisos) this.db.prepare("UPDATE aviso SET movimiento = ? WHERE usuario = ? AND huella = ?").run(id, usuario, a.huella);
      this.recalcular(usuario, id, grupo);
    });
    for (const id of publicados) {
      if (usados.has(id)) continue;
      const viejo = this.movimientoGuardado(usuario, id) as string;
      this.publicar(usuario, id, JSON.stringify({ ...(JSON.parse(viejo) as object), decision: "no_contado", revisar: false }));
    }
  }

  /** Cada movimiento ya publicado va al grupo que más avisos suyos tiene; a los grupos sin ninguno, un id nuevo. */
  private repartirIds(usuario: string, grupos: readonly Grupo<Guardado>[], anterior: ReadonlyMap<string, string>, publicados: ReadonlySet<string>): string[] {
    const cuentas: { id: string; grupo: number; n: number }[] = [];
    grupos.forEach((g, grupo) => {
      const porId = new Map<string, number>();
      for (const a of g.avisos) {
        const id = anterior.get(a.huella) as string;
        if (publicados.has(id)) porId.set(id, (porId.get(id) ?? 0) + 1);
      }
      for (const [id, n] of porId) cuentas.push({ id, grupo, n });
    });
    cuentas.sort((x, y) => y.n - x.n || (x.id < y.id ? -1 : 1) || x.grupo - y.grupo);
    const ids: (string | undefined)[] = grupos.map(() => undefined);
    const usados = new Set<string>();
    for (const { id, grupo } of cuentas) {
      if (ids[grupo] !== undefined || usados.has(id)) continue;
      ids[grupo] = id;
      usados.add(id);
    }
    return ids.map((id, i) => {
      if (id !== undefined) return id;
      const nuevo = (grupos[i] as Grupo<Guardado>).avisos.map((a) => idDe([usuario, "correo", a.huella])).find((c) => !usados.has(c) && !publicados.has(c)) ?? idDe([usuario, "grupo", ...(grupos[i] as Grupo<Guardado>).avisos.map((a) => a.huella)]);
      usados.add(nuevo);
      return nuevo;
    });
  }

  private decisionPublicada(usuario: string, id: string): string | undefined {
    const datos = this.movimientoGuardado(usuario, id);
    return datos === undefined ? undefined : (JSON.parse(datos) as { decision: string }).decision;
  }

  private movimientoGuardado(usuario: string, id: string): string | undefined {
    return (this.db.prepare("SELECT datos FROM movimiento WHERE usuario = ? AND id = ?").get(usuario, id) as { datos: string } | undefined)?.datos;
  }

  private publicar(usuario: string, id: string, datos: string): void {
    if (this.movimientoGuardado(usuario, id) === datos) return;
    const { ultima } = this.db.prepare("INSERT INTO secuencia (usuario, ultima) VALUES (?, 1) ON CONFLICT (usuario) DO UPDATE SET ultima = ultima + 1 RETURNING ultima").get(usuario) as { ultima: number };
    this.db.prepare("INSERT OR REPLACE INTO movimiento (usuario, id, version, datos) VALUES (?, ?, ?, ?)").run(usuario, id, ultima, datos);
  }

  /** La llama la restauración de una copia: las versiones se van a repetir y la app tiene que bajar todo. */
  cambiarEpoca(): void {
    enTransaccion(this.db, () => {
      this.db.prepare("UPDATE meta SET valor = ? WHERE clave = 'epoca'").run(randomUUID());
      this.db.exec("UPDATE secuencia SET entregada = 0, confirmada = 0");
    });
  }

  /** Después de corregir cómo se calcula: lo que cambie sale con versión nueva. */
  recalcularTodo(): void {
    enTransaccion(this.db, () => {
      const filas = this.db.prepare("SELECT DISTINCT usuario, operacion, CASE WHEN operacion IS NULL THEN movimiento END AS suelto FROM aviso ORDER BY usuario, operacion, suelto").all() as { usuario: string; operacion: string | null; suelto: string | null }[];
      for (const { usuario, operacion, suelto } of filas) {
        if (operacion !== null) {
          this.repartir(usuario, operacion);
          continue;
        }
        const { datos } = this.db.prepare("SELECT datos FROM aviso WHERE usuario = ? AND movimiento = ?").get(usuario, suelto) as { datos: string };
        this.recalcular(usuario, suelto as string, { avisos: [JSON.parse(datos) as Guardado], repetido: false, dudoso: false });
      }
    });
  }

  /** `epoca`: la que la app tenía; si cambió, su cursor ya no vale. */
  entregar(usuario: string, pedida: number, epoca?: string): Entrega {
    // la época se lee una sola vez: si cambia mientras se arma la entrega, se vuelve a empezar con la nueva
    for (let vuelta = 0; ; vuelta++) {
      const actual = this.epoca();
      // se lee sin tomar el candado de escritura: la mayoría de las veces no hay nada nuevo
      const ultima = (this.db.prepare("SELECT ultima FROM secuencia WHERE usuario = ?").get(usuario) as { ultima: number } | undefined)?.ultima ?? 0;
      // un cursor que acá no existió viene de antes de una restauración, o está roto
      const vigente = epoca === undefined || epoca === actual;
      const desde = vigente && Number.isSafeInteger(pedida) && pedida >= 0 && pedida <= ultima ? pedida : 0;
      const filas = this.db.prepare("SELECT version, datos FROM movimiento WHERE usuario = ? AND version > ? ORDER BY version LIMIT ?").all(usuario, desde, MAX_POR_ENTREGA + 1) as { version: number; datos: string }[];
      const entregadas = filas.slice(0, MAX_POR_ENTREGA);
      const hasta = entregadas.at(-1)?.version ?? desde;
      // solo se puede confirmar lo que alguna vez salió, y solo en la época en que salió
      const sigue = entregadas.length === 0 ? this.epoca() === actual : enTransaccion(this.db, () => this.epoca() === actual && (this.db.prepare("UPDATE secuencia SET entregada = max(entregada, ?) WHERE usuario = ?").run(hasta, usuario), true));
      if (sigue || vuelta >= 3) {
        return {
          epoca: actual,
          hasta,
          hayMas: filas.length > MAX_POR_ENTREGA,
          movimientos: entregadas.map((f) => ({ ...(JSON.parse(f.datos) as Omit<Movimiento, "version">), version: f.version })),
        };
      }
    }
  }

  /** `false` si la época no es la actual o se quiere confirmar lo que no se entregó: la app baja desde 0. */
  confirmar(usuario: string, epoca: string, hasta: number): boolean {
    return enTransaccion(this.db, () => {
      if (epoca !== this.epoca() || !Number.isSafeInteger(hasta) || hasta < 0) return false;
      const { changes } = this.db.prepare("UPDATE secuencia SET confirmada = max(confirmada, ?) WHERE usuario = ? AND entregada >= ?").run(hasta, usuario, hasta);
      return changes === 1 || hasta === 0;
    });
  }

  private epoca(): string {
    return (this.db.prepare("SELECT valor FROM meta WHERE clave = 'epoca'").get() as { valor: string }).valor;
  }

  private recalcular(usuario: string, id: string, grupo: Grupo<Guardado>): void {
    const guardados = [...grupo.avisos].sort((a, b) => (a.huella < b.huella ? -1 : 1));
    const avisos = guardados.map((g) => {
      const aviso = { ...g.aviso, fecha: g.aviso.fecha === null ? null : new Date(g.aviso.fecha) };
      // una anulación que podía ser de otra operación no se aplica sola
      return grupo.dudoso && ES_ANULACION[aviso.estado] ? { ...aviso, confiable: false } : aviso;
    });
    const { resolucion, fecha, ...operacion } = resolver(avisos as [AvisoDeOperacion]);
    // lo que la operación no calcula sale de los cargos antes que de sus anulaciones, y de lo confiable antes
    // que de lo dudoso; lo vacío no pisa
    const peso = (g: Guardado) => (ES_ANULACION[g.aviso.estado] ? 2 : 0) + (g.aviso.confiable ? 0 : 1);
    const enOrden = [...guardados].sort((a, b) => peso(a) - peso(b));
    const principal = enOrden[0] as Guardado;
    const { repetido } = grupo;
    const movimiento: Omit<Movimiento, "version"> = {
      ...operacion,
      id,
      // un número ya usado puede ser el mismo pago avisado de nuevo: no se registra solo
      decision: repetido && resolucion === "gasto" ? "candidato" : resolucion,
      revisar: operacion.revisar || (repetido && resolucion !== "no_contado"),
      fecha: fecha?.toISOString() ?? null,
      fuente: principal.fuente,
      operacion: principal.numero,
      tipo: principal.tipo,
      direccion: enOrden.find((g) => g.direccion !== null)?.direccion ?? null,
      categoria: enOrden.find((g) => g.categoria !== null)?.categoria ?? null,
      motivos: [...new Set(guardados.flatMap((g) => g.motivos))].sort(),
      verificado: guardados.every((g) => g.verificado),
    };
    this.publicar(usuario, id, JSON.stringify(movimiento));
  }
}

/** Con JSON ningún valor puede hacerse pasar por dos. */
function idDe(clave: readonly (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(clave)).digest("hex");
}
