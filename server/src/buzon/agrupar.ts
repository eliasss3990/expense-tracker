/**
 * Reparte los avisos que comparten número en operaciones. Se hace sobre todos cada vez y en un orden propio:
 * el orden de llegada no cambia el reparto.
 */
import { ES_ANULACION, type Direccion, type EstadoDeOperacion } from "../decision/tabla.js";

/** Más separados que esto, dos cargos con el mismo número son dos operaciones. */
const VENTANA_DEL_MISMO_CARGO_MS = 24 * 60 * 60 * 1000;

export interface Agrupable {
  readonly huella: string;
  readonly verificado: boolean;
  readonly direccion: Direccion | null;
  readonly aviso: {
    readonly estado: EstadoDeOperacion;
    readonly confiable: boolean;
    readonly importe: number | null;
    readonly moneda: string | null;
    /** ISO 8601. */
    readonly fecha: string | null;
  };
}

export interface Grupo<T> {
  readonly avisos: T[];
  /** Hay otra operación con su número anterior a esta: puede ser el mismo pago avisado de nuevo. */
  repetido: boolean;
  /** Una anulación podía ser de esta o de otra: hay que preguntar. */
  dudoso: boolean;
}

const esAnulacion = (a: Agrupable): boolean => ES_ANULACION[a.aviso.estado];
const instante = (a: Agrupable): number => (a.aviso.fecha === null ? Number.POSITIVE_INFINITY : Date.parse(a.aviso.fecha));
/** Con fecha antes que sin ella, y a igualdad por huella. */
const porFecha = (a: Agrupable, b: Agrupable): number => (instante(a) === instante(b) ? (a.huella < b.huella ? -1 : 1) : instante(a) < instante(b) ? -1 : 1);
const primero = <T extends Agrupable, V>(avisos: readonly T[], dato: (a: T) => V | null): V | null => avisos.map(dato).find((v) => v !== null) ?? null;
const iguales = <V>(a: V | null, b: V | null): boolean => a === null || b === null || a === b;

const importeCompatible = <T extends Agrupable>(grupo: readonly T[], a: T): boolean =>
  iguales(primero(grupo, (g) => g.aviso.importe), a.aviso.importe) && iguales(primero(grupo, (g) => g.aviso.moneda), a.aviso.moneda);

function esElMismoCargo<T extends Agrupable>(grupo: readonly T[], a: T): boolean {
  if (!importeCompatible(grupo, a) || !iguales(primero(grupo, (g) => g.direccion), a.direccion)) return false;
  // contra la primera fecha del grupo, para que no se encadenen de a un día
  const desde = primero(grupo, (g) => (g.aviso.fecha === null ? null : instante(g)));
  return desde === null || a.aviso.fecha === null || instante(a) - desde <= VENTANA_DEL_MISMO_CARGO_MS;
}

export function agrupar<T extends Agrupable>(avisos: readonly T[]): Grupo<T>[] {
  // lo sin verificar nunca se mezcla con lo verificado, ni lo vuelve repetido
  return [true, false].flatMap((verificado) => repartir(avisos.filter((a) => a.verificado === verificado).sort(porFecha), avisos.some((a) => a.verificado !== verificado)));
}

/** Relojes y zonas distintas, o una fecha sin hora: una anulación puede figurar un poco antes que su cargo. */
const MARGEN_DE_FECHA_MS = 24 * 60 * 60 * 1000;

function repartir<T extends Agrupable>(ordenados: readonly T[], hayDeOtroTipo: boolean): Grupo<T>[] {
  const cargos: Grupo<T>[] = [];
  for (const aviso of ordenados.filter((a) => !esAnulacion(a))) {
    const posibles = cargos.filter((g) => esElMismoCargo(g.avisos, aviso));
    // sin fecha y con varios posibles no se sabe de cuál es: queda aparte y se pregunta
    const unico = aviso.aviso.fecha !== null ? posibles.at(-1) : posibles.length === 1 ? posibles[0] : undefined;
    if (unico) unico.avisos.push(aviso);
    else cargos.push({ avisos: [aviso], repetido: cargos.length > 0, dudoso: false });
  }

  const sueltas: Grupo<T>[] = [];
  const anuladas = new Set<Grupo<T>>();
  for (const anulacion of ordenados.filter(esAnulacion)) {
    // un cargo bien posterior a la anulación no puede ser el anulado; sin otro a quién, se la da al más cercano
    const fechaDe = (g: Grupo<T>): number => primero(g.avisos, (a) => (a.aviso.fecha === null ? null : instante(a))) ?? Number.NaN;
    const anteriores = cargos.filter((g) => Number.isNaN(fechaDe(g)) || anulacion.aviso.fecha === null || fechaDe(g) <= instante(anulacion) + MARGEN_DE_FECHA_MS);
    const posibles = anteriores.length > 0 ? anteriores : cargos;
    // una devolución entra: si hay dos lados, es del que salió
    const salientes = posibles.filter((g) => primero(g.avisos, (a) => a.direccion) !== "entra");
    const deEseLado = salientes.length > 0 ? salientes : posibles;
    const delImporte = deEseLado.filter((g) => importeCompatible(g.avisos, anulacion));
    const libres = delImporte.filter((g) => !anuladas.has(g));
    // con varios posibles se pregunta por el primero, que es el que cuenta
    const elegido = libres[0] ?? delImporte.at(-1) ?? deEseLado.at(-1);
    if (!elegido) {
      const junta = sueltas.find((g) => importeCompatible(g.avisos, anulacion));
      if (junta) junta.avisos.push(anulacion);
      else sueltas.push({ avisos: [anulacion], repetido: false, dudoso: hayDeOtroTipo });
      continue;
    }
    elegido.avisos.push(anulacion);
    if (libres.length > 1) elegido.dudoso = true;
    if (delImporte.length > 0) anuladas.add(elegido);
  }
  return [...cargos, ...sueltas];
}
