/**
 * Deja pasar pocas líneas por minuto de un mismo tipo y cuenta las demás: quien se conecta sin parar no
 * puede llenar el disco a fuerza de rechazos.
 */
export function registroAcotado(registrar: (mensaje: string) => void, porMinuto = 10, ahora: () => number = () => performance.now()): (mensaje: string) => void {
  let ventana = ahora();
  let escritas = 0;
  let omitidas = 0;
  return (mensaje) => {
    const t = ahora();
    if (t - ventana >= 60_000) {
      if (omitidas > 0) registrar(`${omitidas} avisos parecidos sin escribir`);
      ventana = t;
      escritas = 0;
      omitidas = 0;
    }
    if (escritas < porMinuto) {
      escritas++;
      registrar(mensaje);
    } else omitidas++;
  };
}
