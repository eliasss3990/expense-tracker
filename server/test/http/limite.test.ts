import { describe, expect, it } from "vitest";
import { claveDeDireccion, LimiteDeFrecuencia } from "../../src/http/limite.js";

describe("LimiteDeFrecuencia", () => {
  it("deja pasar hasta el tope por ventana y después corta; la ventana siguiente empieza de cero", () => {
    let t = 0;
    const limite = new LimiteDeFrecuencia(3, 1000, () => t);
    expect([1, 2, 3, 4, 5].map(() => limite.tomar("a"))).toEqual([true, true, true, false, false]);
    expect(limite.tomar("b")).toBe(true);
    t = 1000;
    expect(limite.tomar("a")).toBe(true);
    expect(limite.cuantos("a")).toBe(1);
  });

  it("cuantos no cuenta de más ni de una ventana vencida", () => {
    let t = 0;
    const limite = new LimiteDeFrecuencia(3, 1000, () => t);
    expect(limite.cuantos("x")).toBe(0);
    limite.tomar("x");
    expect(limite.cuantos("x")).toBe(1);
    expect(limite.cuantos("x")).toBe(1);
    t = 5000;
    expect(limite.cuantos("x")).toBe(0);
  });

  it("con millones de claves distintas la memoria no crece sin fin", () => {
    const limite = new LimiteDeFrecuencia(1, 60_000, () => 0, 100);
    for (let i = 0; i < 10_000; i++) limite.tomar(`ip-${i}`);
    expect((limite as unknown as { ventanas: Map<string, unknown> }).ventanas.size).toBeLessThanOrEqual(100);
  });

  it("al llenarse expulsa lo más viejo y no se olvida de todos", () => {
    let t = 0;
    const limite = new LimiteDeFrecuencia(1, 60_000, () => t, 100);
    for (let i = 0; i < 100; i++) {
      t = i;
      limite.tomar(`ip-${i}`);
    }
    t = 100;
    limite.tomar("nueva");
    // la más reciente sigue contada; la más vieja se fue
    expect(limite.cuantos("ip-99")).toBe(1);
    expect(limite.cuantos("ip-0")).toBe(0);
    expect(limite.cuantos("nueva")).toBe(1);
  });
});

describe("claveDeDireccion", () => {
  it.each([
    ["200.1.2.3", "200.1.2.3"],
    ["::ffff:200.1.2.3", "200.1.2.3"],
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:0db8:0001:0002::/64"],
    ["2001:DB8:1:2::1", "2001:0db8:0001:0002::/64"],
    ["2001:db8:1:2:ffff::", "2001:0db8:0001:0002::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
  ])("%s", (ip, clave) => {
    expect(claveDeDireccion(ip)).toBe(clave);
  });

  it("dos direcciones de la misma red /64 dan la misma clave, y de otra red, otra", () => {
    expect(claveDeDireccion("2001:db8:1:2::1")).toBe(claveDeDireccion("2001:db8:1:2:ffff:ffff:ffff:ffff"));
    expect(claveDeDireccion("2001:db8:1:3::1")).not.toBe(claveDeDireccion("2001:db8:1:2::1"));
  });
});
