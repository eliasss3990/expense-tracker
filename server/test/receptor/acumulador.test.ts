import { describe, expect, it } from "vitest";
import { Acumulador } from "../../src/receptor/acumulador.js";

describe("Acumulador", () => {
  it("copia cada parte: no se queda con los trozos que recibe", () => {
    const acumulador = new Acumulador(100);
    const partes = [Buffer.from("uno "), Buffer.from("dos")];
    for (const parte of partes) acumulador.agregar(parte);
    for (const parte of partes) parte.fill(0);
    expect(acumulador.contenido().toString()).toBe("uno dos");
  });

  it("junta muchas partes chicas, también cuando tiene que crecer", () => {
    const acumulador = new Acumulador(300_000);
    for (let i = 0; i < 200_000; i++) acumulador.agregar(Buffer.from([i % 256]));
    const todo = acumulador.contenido();
    expect(todo.length).toBe(200_000);
    expect(todo[199_999]).toBe(199_999 % 256);
    expect(todo[65_536]).toBe(65_536 % 256);
  });

  it("al pasar el tope lo marca y suelta lo que tenía", () => {
    const acumulador = new Acumulador(4);
    acumulador.agregar(Buffer.from("abc"));
    acumulador.agregar(Buffer.from("de"));
    acumulador.agregar(Buffer.from("f"));
    expect(acumulador.excedido).toBe(true);
    expect(acumulador.contenido().length).toBe(0);
  });
});
