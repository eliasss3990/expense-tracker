import { describe, expect, it } from "vitest";
import { registroAcotado } from "../../src/receptor/registroAcotado.js";

describe("registroAcotado", () => {
  it("escribe pocas por minuto y después dice cuántas calló", () => {
    const lineas: string[] = [];
    let reloj = 0;
    const registrar = registroAcotado((l) => lineas.push(l), 3, () => reloj);
    for (let i = 0; i < 100; i++) registrar(`r${i}`);
    expect(lineas).toEqual(["r0", "r1", "r2"]);
    reloj += 60_000;
    registrar("nueva");
    expect(lineas.slice(3)).toEqual(["97 avisos parecidos sin escribir", "nueva"]);
    reloj += 60_000;
    registrar("otra");
    expect(lineas.at(-1)).toBe("otra");
    expect(lineas).toHaveLength(6);
  });
});
