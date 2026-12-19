/** Qué se hace con un correo ya verificado e interpretado. Ante la duda, candidato. */

export type Direccion = "sale" | "entra" | "propia";
export type ModoDeFuente = "observacion" | "automatico" | "bloqueada";

export type EstadoDeOperacion = "cargada" | "confirmada" | "rechazada" | "anulada" | "devuelta";

/** Lo que sacó del correo la plantilla de la fuente, con código. `null`: no lo encontró o había más de uno. */
export type LecturaDePlantilla =
  | { readonly tipo: "no_es_movimiento" }
  /** No entiende el correo: la fuente pudo cambiar su formato. */
  | { readonly tipo: "no_reconocido" }
  | {
      readonly tipo: "movimiento";
      readonly estado: EstadoDeOperacion;
      readonly direccion: Direccion;
      /** Un banco: nombra al titular o su cuenta. Un comercio: va dirigido a su correo. */
      readonly titular: boolean;
      /** El destino está a nombre del titular pero en una cuenta que no cargó. */
      readonly aCuentaPropiaSinCargar: boolean;
      readonly importe: number | null;
      /** Código de la moneda del importe. */
      readonly moneda: string | null;
      readonly numero: string | null;
      readonly fecha: Date | null;
    };

export interface LecturaDeIa {
  readonly esMovimiento: boolean;
  readonly direccion: Direccion | null;
  readonly importe: number | null;
}

export interface Aviso {
  /** Un fallo pasajero de la verificación no llega acá: se reintenta antes. */
  readonly firma: "valida" | "sospechosa";
  /** `undefined`: remitente que no está dado de alta. */
  readonly fuente: ModoDeFuente | undefined;
  /** `undefined`: la fuente no tiene plantilla. */
  readonly plantilla: LecturaDePlantilla | undefined;
  /** `null`: la IA no dio una respuesta utilizable. */
  readonly ia: LecturaDeIa | null;
  /** El `To` firmado es el correo del titular. */
  readonly dirigidoAlTitular: boolean;
  readonly recibido: Date;
}

export type Motivo =
  | "firma_no_valida"
  | "sin_verificar"
  | "fuente_bloqueada"
  | "fuente_desconocida"
  | "fuente_en_observacion"
  | "sin_plantilla"
  | "la_plantilla_dice_que_no_es"
  | "entra"
  | "entre_cuentas_propias"
  | "a_cuenta_propia_sin_cargar"
  | "ia_no_valida"
  | "no_reconocido"
  | "la_ia_dice_que_no_es"
  | "la_ia_ve_un_movimiento"
  | "no_nombra_al_titular"
  | "no_dirigido_al_titular"
  | "sin_importe"
  | "importe_no_coincide"
  | "otra_moneda"
  | "direccion_no_coincide"
  | "sin_numero"
  | "sin_fecha"
  | "fecha_fuera_de_plazo"
  | "sin_texto"
  | "codigo_de_seguridad"
  | "texto_cortado";

export type Decision =
  /** Sin movimiento, con aviso: es de una fuente dada de alta. */
  | { readonly tipo: "sospechoso"; readonly motivos: readonly Motivo[] }
  | { readonly tipo: "descartado" | "no_contado" | "candidato"; readonly motivos: readonly Motivo[] }
  /** Rechazo, anulación o devolución. Sin motivos en contra puede aplicarse solo; si no, se pregunta. */
  | { readonly tipo: "anulacion"; readonly motivos: readonly Motivo[] }
  | { readonly tipo: "gasto"; readonly motivos: readonly [] };

const DIA_MS = 24 * 60 * 60 * 1000;
export const DIAS_DE_ATRASO = 7;
/** Relojes y zonas distintas: una operación puede figurar un poco después de recibido su aviso. */
const ADELANTO_TOLERADO_MS = DIA_MS;
const MONEDA_QUE_CUENTA = "PYG";

export function decidir(aviso: Aviso): Decision {
  const { fuente, plantilla, ia } = aviso;
  if (fuente === "bloqueada") return { tipo: "descartado", motivos: ["fuente_bloqueada"] };
  if (fuente === undefined) {
    // sin fuente dada de alta no se le cree ni a una plantilla; el filtro trae comprobantes de cualquiera
    return { tipo: "candidato", motivos: aviso.firma === "valida" ? ["fuente_desconocida"] : ["fuente_desconocida", "sin_verificar"] };
  }
  if (aviso.firma !== "valida") return { tipo: "sospechoso", motivos: ["firma_no_valida"] };

  const observando: Motivo[] = fuente === "observacion" ? ["fuente_en_observacion"] : [];
  // antes que la dirección: una devolución entra, y tiene que llegar al gasto que anula
  if (plantilla?.tipo === "movimiento" && ES_ANULACION[plantilla.estado]) {
    return { tipo: "anulacion", motivos: [...observando, ...(ia ? controlar(aviso, plantilla, ia) : (["ia_no_valida"] as const))] };
  }
  if (!ia) return { tipo: "candidato", motivos: [...observando, "ia_no_valida"] };
  if (plantilla?.tipo === "no_reconocido") return { tipo: "candidato", motivos: [...observando, "no_reconocido"] };
  // lo que no cuenta solo lo decide una plantilla de una fuente ya observada
  const noCuenta = (motivo: Motivo, coincide: boolean, contra: Motivo): Decision => {
    if (!coincide) return { tipo: "candidato", motivos: [...observando, motivo, contra] };
    return observando.length > 0 ? { tipo: "candidato", motivos: [...observando, motivo] } : { tipo: "no_contado", motivos: [motivo] };
  };

  if (plantilla?.tipo === "no_es_movimiento") {
    // si la IA ve un movimiento, o algo de él, donde la plantilla no, puede haber cambiado el formato
    const nada = !ia.esMovimiento && ia.direccion === null && ia.importe === null;
    return noCuenta("la_plantilla_dice_que_no_es", nada, "la_ia_ve_un_movimiento");
  }
  if (plantilla && (plantilla.direccion === "entra" || (plantilla.direccion === "propia" && !plantilla.aCuentaPropiaSinCargar))) {
    const motivo = plantilla.direccion === "entra" ? "entra" : "entre_cuentas_propias";
    return noCuenta(motivo, ia.direccion === null || ia.direccion === plantilla.direccion, "direccion_no_coincide");
  }

  if (!plantilla) {
    return { tipo: "candidato", motivos: [...observando, ...(ia.esMovimiento ? [] : (["la_ia_dice_que_no_es"] as const)), "sin_plantilla"] };
  }
  const motivos = [...observando, ...controlar(aviso, plantilla, ia)];
  return motivos.length === 0 ? { tipo: "gasto", motivos: [] } : { tipo: "candidato", motivos };
}

export const ES_ANULACION: Record<EstadoDeOperacion, boolean> = { cargada: false, confirmada: false, rechazada: true, anulada: true, devuelta: true };

/** Lo que impide aplicar sola una operación, sea un cargo o su anulación. */
function controlar(aviso: Aviso, plantilla: Extract<LecturaDePlantilla, { tipo: "movimiento" }>, ia: LecturaDeIa): Motivo[] {
  const motivos: Motivo[] = [];
  if (!ia.esMovimiento) motivos.push("la_ia_dice_que_no_es");
  if (plantilla.aCuentaPropiaSinCargar && plantilla.direccion !== "entra") motivos.push("a_cuenta_propia_sin_cargar");
  if (!plantilla.titular) motivos.push("no_nombra_al_titular");
  if (!aviso.dirigidoAlTitular) motivos.push("no_dirigido_al_titular");
  const { importe } = plantilla;
  if (importe === null || !Number.isSafeInteger(importe) || importe <= 0) motivos.push("sin_importe");
  else if (ia.importe !== importe) motivos.push("importe_no_coincide");
  if (plantilla.moneda !== MONEDA_QUE_CUENTA) motivos.push("otra_moneda");
  if (ia.direccion !== plantilla.direccion) motivos.push("direccion_no_coincide");
  if (!plantilla.numero?.trim()) motivos.push("sin_numero");
  motivos.push(...revisarFecha(plantilla.fecha, aviso.recibido));
  return motivos;
}

function revisarFecha(fecha: Date | null, recibido: Date): Motivo[] {
  if (fecha === null) return ["sin_fecha"];
  const atraso = recibido.getTime() - fecha.getTime();
  // con una fecha inválida el atraso es NaN y ninguna comparación da verdadero: se exige estar dentro
  return atraso <= DIAS_DE_ATRASO * DIA_MS && atraso >= -ADELANTO_TOLERADO_MS ? [] : ["fecha_fuera_de_plazo"];
}
