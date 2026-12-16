/**
 * Junta las partes de un mensaje copiándolas en un solo bloque que crece. Guardar las partes sueltas
 * no sirve: un mensaje de líneas con punto llega en más de un millón de trozos y agota la memoria.
 */
export class Acumulador {
  private bloque = Buffer.alloc(0);
  private usado = 0;
  /** Se pasó del tope: lo que sigue se descarta. */
  excedido = false;

  constructor(private readonly tope: number) {}

  agregar(parte: Buffer): void {
    if (this.excedido) return;
    const total = this.usado + parte.length;
    if (total > this.tope) {
      this.excedido = true;
      this.bloque = Buffer.alloc(0);
      this.usado = 0;
      return;
    }
    if (total > this.bloque.length) {
      const nuevo = Buffer.alloc(Math.min(this.tope, Math.max(total, this.bloque.length * 2, 64 * 1024)));
      this.bloque.copy(nuevo, 0, 0, this.usado);
      this.bloque = nuevo;
    }
    parte.copy(this.bloque, this.usado);
    this.usado = total;
  }

  contenido(): Buffer {
    return this.bloque.subarray(0, this.usado);
  }
}
