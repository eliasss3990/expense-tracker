/** Lo que la IA lee de un correo como fecha, llevado a un instante, en la zona del titular si el correo no dice otra. */

const FORMA = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/** Cuántos milisegundos suma la zona al UTC en ese instante. */
function desfase(instante: number, zona: string): number {
  const partes = new Intl.DateTimeFormat("en-US", { timeZone: zona, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(instante));
  const v = (tipo: string): number => Number(partes.find((p) => p.type === tipo)?.value);
  return Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second")) - Math.floor(instante / 1000) * 1000;
}

/** `undefined` si no se entiende o no es plausible (fuera de 2000 a 2100, o con un día que no existe). */
export function aInstante(texto: string, zona: string): Date | undefined {
  const m = FORMA.exec(texto.trim());
  if (!m) return undefined;
  const [anio, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // sin hora: mediodía, para que ningún cambio de zona lo mueva de día
  const [hora, minuto, segundo] = m[4] === undefined ? [12, 0, 0] : [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (anio < 2000 || anio > 2100 || mes < 1 || mes > 12 || dia < 1 || dia > 31 || hora > 23 || minuto > 59 || segundo > 59) return undefined;
  const pared = Date.UTC(anio, mes - 1, dia, hora, minuto, segundo);
  // el día tiene que existir (31 de febrero se corre al mes siguiente)
  if (new Date(pared).getUTCDate() !== dia) return undefined;
  const marca = m[7];
  if (marca === "Z") return new Date(pared);
  if (marca !== undefined) {
    const signo = marca.startsWith("-") ? -1 : 1;
    const digitos = marca.slice(1).replace(":", "");
    return new Date(pared - signo * (Number(digitos.slice(0, 2)) * 60 + Number(digitos.slice(2))) * 60_000);
  }
  // hora de pared de la zona: se busca el instante que en esa zona marca esa hora (dos pasadas cubren el cambio de hora)
  let instante = pared - desfase(pared, zona);
  instante = pared - desfase(instante, zona);
  return new Date(instante);
}
