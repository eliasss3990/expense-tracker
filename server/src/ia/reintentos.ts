/**
 * Cuándo volver a probar con la IA caída. La caída es del servicio y se cuenta una sola vez, no por correo:
 * una caída larga no puede agotar los intentos de nadie.
 */

const MINUTO = 60_000;
const HORA = 60 * MINUTO;
/** Después del último se repite cada uno. */
const ESPERAS = [MINUTO, 5 * MINUTO, 15 * MINUTO, HORA];
export const PLAZO_DE_LA_CAIDA_MS = 24 * HORA;
/** Sin cupo se espera sin apuro y sin contar para el plazo. */
export const ESPERA_SIN_CUPO_MS = HORA;

export interface Caida {
  readonly desde: number;
  readonly fallos: number;
  /** Cuándo toca el siguiente intento programado. */
  readonly proximo: number;
  /** Desde cuándo se está esperando cupo: ese tiempo no cuenta para el plazo. */
  readonly sinCupoDesde?: number;
}

export interface Plan {
  /** `undefined`: no hay una caída en curso. */
  readonly caida: Caida | undefined;
  /** `null`: no se prueba más hasta que alguien lo pida o llegue un correo. */
  readonly proximo: number | null;
  readonly sinCupo: boolean;
}

export function despuesDeFallar(caida: Caida | undefined, ahora: number): Plan {
  const esperando = caida?.sinCupoDesde === undefined ? 0 : ahora - caida.sinCupoDesde;
  const desde = caida ? caida.desde + esperando : ahora;
  // un correo nuevo o un pedido a mano prueban antes de hora: no agrandan la espera
  const antesDeHora = caida !== undefined && ahora < caida.proximo;
  const fallos = caida ? caida.fallos + (antesDeHora ? 0 : 1) : 1;
  const proximo = antesDeHora ? caida.proximo : ahora + (ESPERAS[Math.min(fallos, ESPERAS.length) - 1] as number);
  return { caida: { desde, fallos, proximo }, proximo: ahora - desde >= PLAZO_DE_LA_CAIDA_MS ? null : proximo, sinCupo: false };
}

export function despuesDeQuedarSinCupo(caida: Caida | undefined, ahora: number): Plan {
  return { caida: caida && { ...caida, sinCupoDesde: caida.sinCupoDesde ?? ahora }, proximo: ahora + ESPERA_SIN_CUPO_MS, sinCupo: true };
}

export const andando = (ahora: number): Plan => ({ caida: undefined, proximo: ahora, sinCupo: false });
