/**
 * Cómo queda una operación según todos los avisos que hay de ella (misma fuente y número). Se calcula sobre
 * el conjunto, así el orden de llegada y los repetidos no cambian nada. Lo que el titular haya editado o
 * borrado no se sabe acá: eso lo respeta la app.
 */
import { ES_ANULACION, type EstadoDeOperacion } from "./tabla.js";

export type Resolucion = "gasto" | "candidato" | "no_contado";

export interface AvisoDeOperacion {
  readonly estado: EstadoDeOperacion;
  /** Lo que se decidió con este aviso solo. */
  readonly resolucion: Resolucion;
  /** Pasó todos los controles: puede aplicarse sin preguntar. */
  readonly confiable: boolean;
  readonly importe: number | null;
  readonly moneda: string | null;
  readonly fecha: Date | null;
  readonly contraparte: string;
  readonly detalle: string;
}

export interface Operacion extends Omit<AvisoDeOperacion, "confiable"> {
  /** Hay algo que el titular tiene que mirar antes de darlo por bueno. */
  readonly revisar: boolean;
}

/** Si conviven, el primero que aparezca da el estado. */
const ORDEN_DE_ANULACION: readonly EstadoDeOperacion[] = ["rechazada", "anulada", "devuelta"];

const importeValido = (importe: number | null): number | null => (importe !== null && Number.isSafeInteger(importe) && importe > 0 ? importe : null);
const fechaValida = (fecha: Date | null): Date | null => (fecha !== null && !Number.isNaN(fecha.getTime()) ? fecha : null);

/** De los que traen algo, primero los confiables; entre iguales gana `mejor`, nunca el que llegó antes. */
function elegir<T>(avisos: readonly AvisoDeOperacion[], dato: (a: AvisoDeOperacion) => T | null, mejor: (a: T, b: T) => number): T | null {
  const con = (grupo: readonly AvisoDeOperacion[]): T[] => grupo.flatMap((a) => dato(a) ?? []);
  const confiables = con(avisos.filter((a) => a.confiable));
  return (confiables.length > 0 ? confiables : con(avisos)).sort(mejor)[0] ?? null;
}

const porTexto = (a: string, b: string): number => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);
/** Que a uno le falte el importe o la moneda no lo contradice. */
const contradice = (a: AvisoDeOperacion, b: AvisoDeOperacion): boolean => {
  const [x, y] = [importeValido(a.importe), importeValido(b.importe)];
  return (x !== null && y !== null && x !== y) || (a.moneda !== null && b.moneda !== null && a.moneda !== b.moneda);
};
const enConflicto = (avisos: readonly AvisoDeOperacion[]): boolean => avisos.some((a) => avisos.some((b) => contradice(a, b)));
const losQueMandan = (avisos: readonly AvisoDeOperacion[]): readonly AvisoDeOperacion[] => {
  const confiables = avisos.filter((a) => a.confiable);
  return confiables.length > 0 ? confiables : avisos;
};
const anulada = (avisos: readonly AvisoDeOperacion[]): EstadoDeOperacion | undefined => {
  const mandan = losQueMandan(avisos);
  return ORDEN_DE_ANULACION.find((estado) => mandan.some((a) => a.estado === estado));
};

export function resolver(avisos: readonly [AvisoDeOperacion, ...AvisoDeOperacion[]]): Operacion {
  const anulaciones = avisos.filter((a) => ES_ANULACION[a.estado]);
  const cargos = avisos.filter((a) => !ES_ANULACION[a.estado]);
  const fuente = cargos.length > 0 ? cargos : anulaciones;

  // importe y moneda salen del mismo aviso: mezclarlos armaría una cifra que nadie informó
  const dinero = elegir(
    fuente,
    (a) => (importeValido(a.importe) === null ? null : a),
    (a, b) => (b.importe as number) - (a.importe as number) || porTexto(a.moneda ?? "", b.moneda ?? ""),
  );
  const datos = {
    importe: dinero ? dinero.importe : null,
    moneda: dinero ? dinero.moneda : null,
    fecha: elegir(fuente, (a) => fechaValida(a.fecha), (a, b) => a.getTime() - b.getTime()),
    contraparte: elegir(fuente, (a) => a.contraparte || null, porTexto) ?? "",
    detalle: elegir(fuente, (a) => a.detalle || null, porTexto) ?? "",
  };

  if (cargos.length === 0) {
    // sin cargo conocido no hay nada que contar
    const estado = anulada(anulaciones) as EstadoDeOperacion;
    return { ...datos, estado, resolucion: "no_contado", revisar: !anulaciones.some((a) => a.confiable) };
  }

  const mandan = losQueMandan(cargos);
  const dice = (resolucion: Resolucion, grupo = mandan): boolean => grupo.some((a) => a.resolucion === resolucion);
  const dudaEntreEllos = enConflicto(mandan) || (dice("gasto") && dice("no_contado"));
  // lo que discrepa sin ser confiable no cambia nada: solo se pide mirarlo
  const discrepa = enConflicto(cargos) || (dice("gasto", cargos) && dice("no_contado", cargos));
  const cargado: Operacion = {
    ...datos,
    estado: mandan.some((a) => a.estado === "confirmada") ? "confirmada" : "cargada",
    resolucion: dudaEntreEllos ? "candidato" : dice("gasto") ? "gasto" : dice("candidato") ? "candidato" : "no_contado",
    revisar: discrepa,
  };
  if (anulaciones.length === 0) return cargado;

  // solo quita una anulación confiable cuyo importe no contradiga a un cargo que mande; una parcial o dudosa
  // se pregunta. Una vez que puede aplicarse, ningún aviso posterior la deshace
  // una devolución puede ser de una parte: si no se sabe cuánto fue el cargo, se pregunta
  const alcanza = (a: AvisoDeOperacion, cargo: AvisoDeOperacion): boolean => !contradice(a, cargo) && (a.estado !== "devuelta" || importeValido(cargo.importe) !== null);
  const aplicables = anulaciones.filter((a) => a.confiable && importeValido(a.importe) !== null && mandan.some((cargo) => alcanza(a, cargo)));
  const estado = anulada(aplicables);
  if (!estado) return { ...cargado, revisar: true };
  // confirmado después de rechazado puede ser un reintento que salió bien
  const reintento = estado === "rechazada" && cargos.some((a) => a.estado === "confirmada");
  return { ...cargado, estado, resolucion: "no_contado", revisar: discrepa || reintento };
}
