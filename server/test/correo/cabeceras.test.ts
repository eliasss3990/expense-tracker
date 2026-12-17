import { describe, expect, it } from "vitest";
import { partirMensaje } from "../../src/correo/cabeceras.js";

const partir = (texto: string) => partirMensaje(Buffer.from(texto, "latin1"));

describe("partirMensaje", () => {
  it("conserva cada línea tal como vino y une las continuaciones en el valor", () => {
    const m = partir("Subject: uno\r\n dos\r\nX-Raro:\tñ\r\n\r\ncuerpo");
    expect(m?.cabeceras.map((c) => c.nombre)).toEqual(["subject", "x-raro"]);
    expect(m?.cabeceras[0]).toMatchObject({ valor: " uno dos", crudo: "Subject: uno\r\n dos\r\n" });
    expect(m?.resto.toString("latin1")).toBe("\r\ncuerpo");
    expect(Buffer.from(m!.cabeceras.map((c) => c.crudo).join(""), "latin1").toString("latin1")).toContain("ñ");
  });

  it.each([
    ["sin línea vacía", "A: 1\r\n"],
    ["con un salto suelto dentro de una línea", "A: 1\nB: 2\r\n\r\nx"],
    ["con un salto suelto en una continuación", "A: 1\r\n x\nB: 2\r\n\r\ny"],
    ["con un retorno suelto", "A: 1\rB: 2\r\n\r\nx"],
    ["que empieza con una continuación", " x\r\n\r\ny"],
    ["con una línea que no es cabecera", "hola mundo\r\n\r\ny"],
  ])("no acepta un mensaje %s", (_caso, texto) => {
    expect(partir(texto)).toBeUndefined();
  });

  it("no acepta cabeceras desmesuradas", () => {
    expect(partir(`${"X-A: relleno\r\n".repeat(30_000)}\r\ncuerpo`)).toBeUndefined();
    expect(partir(`${"X-A: relleno\r\n".repeat(1000)}\r\ncuerpo`)).toBeDefined();
  });
});
