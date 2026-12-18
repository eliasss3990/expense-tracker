/** Ventana fija por clave: cuenta pedidos y dice si ya pasó el tope. En memoria; se vacía solo. */
export class LimiteDeFrecuencia {
  private ventanas = new Map<string, { desde: number; n: number }>();

  constructor(
    private readonly maximo: number,
    private readonly ventanaMs: number,
    private readonly ahora: () => number = Date.now,
    private readonly maxClaves = 10_000,
  ) {}

  /** Cuenta un pedido más; `false` si con él se pasa del tope. */
  tomar(clave: string): boolean {
    const t = this.ahora();
    let v = this.ventanas.get(clave);
    if (!v || t - v.desde >= this.ventanaMs) {
      // con tantas claves distintas se barre lo vencido y, si sigue lleno, lo más viejo: nunca se vacía todo
      if (this.ventanas.size >= this.maxClaves) this.barrer(t);
      this.ventanas.delete(clave);
      v = { desde: t, n: 0 };
      this.ventanas.set(clave, v);
    }
    v.n += 1;
    return v.n <= this.maximo;
  }

  /** Cuántos van en la ventana actual, sin contar uno más. */
  cuantos(clave: string): number {
    const v = this.ventanas.get(clave);
    return v && this.ahora() - v.desde < this.ventanaMs ? v.n : 0;
  }

  private barrer(t: number): void {
    for (const [clave, v] of this.ventanas) if (t - v.desde >= this.ventanaMs) this.ventanas.delete(clave);
    // sigue lleno: se hace lugar con lo más viejo (el mapa conserva el orden de creación), nunca vaciándolo todo
    const objetivo = this.maxClaves - Math.ceil(this.maxClaves / 10);
    for (const clave of this.ventanas.keys()) {
      if (this.ventanas.size <= objetivo) break;
      this.ventanas.delete(clave);
    }
  }
}

/** Una dirección como clave: las IPv6 de una misma red /64 cuentan como una, porque cada una tiene 2^64 direcciones. */
export function claveDeDireccion(ip: string): string {
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1] as string;
  if (!ip.includes(":")) return ip;
  const [antes = "", despues] = ip.toLowerCase().split("::");
  const izquierda = antes === "" ? [] : antes.split(":");
  const derecha = despues === undefined || despues === "" ? [] : despues.split(":");
  const completa = despues === undefined ? izquierda : [...izquierda, ...Array.from({ length: Math.max(0, 8 - izquierda.length - derecha.length) }, () => "0"), ...derecha];
  return `${completa.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}
