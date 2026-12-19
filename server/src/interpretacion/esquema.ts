import { aInstante } from "./fechas.js";

/** Los tipos de operación que se distinguen; «otro» para lo demás. */
export const TIPOS = ["compra", "transferencia", "pago_de_servicio", "retiro", "deposito", "otro"] as const;
export const ESTADOS = ["cargada", "confirmada", "rechazada", "anulada", "devuelta"] as const;

/** JSON Schema (draft-07, sin referencias ni expresiones regulares: lo acepta el servicio de IA tal cual). */
export const ESQUEMA_DEL_CORREO = {
  type: "object",
  properties: {
    esMovimiento: { type: "boolean" },
    estado: { type: "string", enum: [...ESTADOS] },
    direccion: { type: ["string", "null"], enum: ["sale", "entra", null] },
    tipo: { type: "string", enum: [...TIPOS] },
    importe: { type: ["number", "null"] },
    moneda: { type: ["string", "null"], maxLength: 8 },
    fecha: { type: ["string", "null"], maxLength: 40 },
    numero: { type: ["string", "null"], maxLength: 60 },
    contraparte: { type: "string", maxLength: 120 },
    detalle: { type: "string", maxLength: 300 },
  },
  required: ["esMovimiento", "estado", "direccion", "tipo", "importe", "moneda", "fecha", "numero", "contraparte", "detalle"],
  additionalProperties: false,
} as const;

export interface LecturaDelCorreo {
  readonly esMovimiento: boolean;
  readonly estado: (typeof ESTADOS)[number];
  readonly direccion: "sale" | "entra" | null;
  readonly tipo: (typeof TIPOS)[number];
  readonly importe: number | null;
  readonly moneda: string | null;
  readonly fecha: Date | null;
  readonly numero: string | null;
  readonly contraparte: string;
  readonly detalle: string;
}

/** Más que esto no es un monto de una compra: lo escribió alguien para romper algo. */
export const MAX_IMPORTE = 1e13;

const esObjeto = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const texto = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim() : undefined);

/** Se vuelve a comprobar lo que devolvió la IA: el servicio ya validó el esquema, pero no se le cree a ciegas. `undefined`: no sirve. */
export function leerLecturaDelCorreo(valor: unknown, zona: string): LecturaDelCorreo | undefined {
  if (!esObjeto(valor)) return undefined;
  const { esMovimiento, estado, direccion, tipo, importe, moneda, fecha, numero, contraparte, detalle } = valor;
  if (typeof esMovimiento !== "boolean" || !ESTADOS.includes(estado as never) || !TIPOS.includes(tipo as never)) return undefined;
  if (direccion !== null && direccion !== "sale" && direccion !== "entra") return undefined;
  // una cifra que no es un número finito, o negativa, no se acepta; el cero lo trata la tabla de decisión
  if (importe !== null && (typeof importe !== "number" || !Number.isFinite(importe) || importe < 0 || importe > MAX_IMPORTE)) return undefined;
  const monedaLimpia = moneda === null ? null : texto(moneda, 8);
  const numeroLimpio = numero === null ? null : texto(numero, 60);
  const c = texto(contraparte, 120);
  const d = texto(detalle, 300);
  if (monedaLimpia === undefined || numeroLimpio === undefined || c === undefined || d === undefined) return undefined;
  let instante: Date | null = null;
  if (fecha !== null) {
    if (typeof fecha !== "string") return undefined;
    // una fecha que no se entiende no invalida el resto: queda sin fecha y la tabla pide revisar
    instante = aInstante(fecha, zona) ?? null;
  }
  return {
    esMovimiento,
    estado: estado as LecturaDelCorreo["estado"],
    direccion,
    tipo: tipo as LecturaDelCorreo["tipo"],
    importe,
    moneda: monedaLimpia === null || monedaLimpia === "" ? null : monedaLimpia.toUpperCase(),
    fecha: instante,
    numero: numeroLimpio === "" ? null : numeroLimpio,
    contraparte: c,
    detalle: d,
  };
}
