import { describe, expect, it } from "vitest";
import { andando, despuesDeFallar, despuesDeQuedarSinCupo, PLAZO_DE_LA_CAIDA_MS, type Caida } from "../../src/ia/reintentos.js";

const MINUTO = 60_000;

describe("reintentos", () => {
  it("espera 1, 5, 15 y 60 minutos, y después cada hora", () => {
    let caida: Caida | undefined;
    let ahora = 0;
    const esperas: number[] = [];
    for (let i = 0; i < 6; i++) {
      const plan = despuesDeFallar(caida, ahora);
      esperas.push(((plan.proximo as number) - ahora) / MINUTO);
      ahora = plan.proximo as number;
      caida = plan.caida;
    }
    expect(esperas).toEqual([1, 5, 15, 60, 60, 60]);
  });

  it("a las 24 horas se detiene, y sigue contando desde el primer fallo", () => {
    const caida = { desde: 0, fallos: 20, proximo: 0 };
    expect(despuesDeFallar(caida, PLAZO_DE_LA_CAIDA_MS - 1).proximo).not.toBeNull();
    expect(despuesDeFallar(caida, PLAZO_DE_LA_CAIDA_MS)).toMatchObject({ caida: { desde: 0, fallos: 21 }, proximo: null, sinCupo: false });
  });

  const HORA = 60 * MINUTO;

  it("sin cupo se espera una hora y ese tiempo no cuenta, pero lo ya fallado sí", () => {
    const sinCupo = despuesDeQuedarSinCupo({ desde: 0, fallos: 3, proximo: 0 }, 23 * HORA);
    expect(sinCupo).toMatchObject({ proximo: 24 * HORA, sinCupo: true });
    // otra respuesta igual no corre el comienzo de la espera
    const otra = despuesDeQuedarSinCupo(sinCupo.caida, 40 * HORA);
    const vuelve = despuesDeFallar(otra.caida, 50 * HORA);
    expect(vuelve.caida).toMatchObject({ desde: 27 * HORA, fallos: 4 });
    expect(vuelve.proximo).not.toBeNull();
    // le quedaba una hora de plazo
    expect(despuesDeFallar(vuelve.caida, 51 * HORA).proximo).toBeNull();
  });

  it("sin cupo sin caída previa no inventa una, y lo dice", () => {
    expect(despuesDeQuedarSinCupo(undefined, 0)).toEqual({ caida: undefined, proximo: HORA, sinCupo: true });
  });

  it("varios intentos antes de hora no agrandan la espera", () => {
    const primero = despuesDeFallar(undefined, 0);
    let caida = primero.caida;
    for (const ahora of [1000, 2000, 3000]) {
      const plan = despuesDeFallar(caida, ahora);
      expect(plan.proximo).toBe(MINUTO);
      caida = plan.caida;
    }
    expect(despuesDeFallar(caida, MINUTO).proximo).toBe(6 * MINUTO);
  });

  it("cuando anda se olvida la caída", () => {
    expect(andando(5)).toEqual({ caida: undefined, proximo: 5, sinCupo: false });
  });
});
