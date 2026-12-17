import { describe, expect, it } from "vitest";
import { resolver, type AvisoDeOperacion } from "../../src/decision/operacion.js";

const base: AvisoDeOperacion = { estado: "cargada", resolucion: "gasto", confiable: true, importe: 5000, moneda: "PYG", fecha: new Date("2026-03-10"), contraparte: "Tienda", detalle: "" };
const aviso = (cambios: Partial<AvisoDeOperacion> = {}): AvisoDeOperacion => ({ ...base, ...cambios });
const dudoso = (cambios: Partial<AvisoDeOperacion> = {}) => aviso({ resolucion: "candidato", confiable: false, ...cambios });
const de = (...avisos: AvisoDeOperacion[]) => resolver(avisos as [AvisoDeOperacion]);

describe("resolver", () => {
  it("un cargo solo queda como se decidió", () => {
    expect(de(aviso())).toMatchObject({ estado: "cargada", resolucion: "gasto", revisar: false, importe: 5000 });
    expect(de(dudoso()).resolucion).toBe("candidato");
  });

  it.each(["rechazada", "anulada", "devuelta"] as const)("una operación %s sin cargo conocido no cuenta", (estado) => {
    expect(de(aviso({ estado }))).toMatchObject({ estado, resolucion: "no_contado", revisar: false });
    expect(de(dudoso({ estado }))).toMatchObject({ resolucion: "no_contado", revisar: true });
    expect(de(dudoso({ estado }), aviso({ estado })).revisar).toBe(false);
  });

  it("una anulación confiable del mismo importe retira el cargo", () => {
    for (const cargo of [aviso(), dudoso()]) {
      expect(de(cargo, aviso({ estado: "anulada" }))).toMatchObject({ estado: "anulada", resolucion: "no_contado", revisar: false });
    }
  });

  it.each([
    ["dudosa", dudoso({ estado: "devuelta" })],
    ["parcial", aviso({ estado: "devuelta", importe: 1000 })],
    ["en otra moneda", aviso({ estado: "devuelta", moneda: "USD" })],
    ["sin importe", aviso({ estado: "devuelta", importe: null })],
  ])("una anulación %s no quita nada: se pregunta", (_caso, anulacion) => {
    expect(de(aviso(), anulacion)).toMatchObject({ estado: "cargada", resolucion: "gasto", importe: 5000, revisar: true });
  });

  it("un cargo sin importe no toma el de una devolución", () => {
    expect(de(dudoso({ importe: null }), aviso({ estado: "devuelta", importe: 1000 }))).toMatchObject({ importe: null, moneda: null, revisar: true });
  });

  it.each([{ importe: 9000 }, { moneda: "USD" }])("cargos con %o distinto: candidato, y nada se quita solo", (cambio) => {
    const avisos = [aviso(), aviso({ estado: "confirmada", ...cambio })] as const;
    expect(de(...avisos)).toMatchObject({ resolucion: "candidato", revisar: true });
    expect(de(...avisos, aviso({ estado: "anulada" }))).toMatchObject({ resolucion: "no_contado", revisar: true });
  });

  it("un aviso dice gasto y otro que no cuenta: se pregunta", () => {
    expect(de(aviso(), aviso({ resolucion: "no_contado" }))).toMatchObject({ resolucion: "candidato", revisar: true });
  });

  it("la confirmación completa lo que faltaba, sin pisar con vacío", () => {
    const primero = dudoso({ contraparte: "", importe: null, fecha: null, detalle: "d" });
    expect(de(primero, aviso({ estado: "confirmada" }))).toMatchObject({ estado: "confirmada", resolucion: "gasto", importe: 5000, contraparte: "Tienda", detalle: "d" });
  });

  it("importe y moneda salen juntos de un aviso", () => {
    expect(de(dudoso({ importe: null, moneda: "USD" }), aviso())).toMatchObject({ importe: 5000, moneda: "PYG" });
  });

  it.each([0, -1, 9.5, Number.NaN])("el importe %s no vale", (importe) => {
    expect(de(dudoso({ importe })).importe).toBeNull();
    expect(de(dudoso({ importe }), aviso())).toMatchObject({ importe: 5000, revisar: false });
  });

  it("el orden y los repetidos no cambian el resultado", () => {
    const variantes = [
      aviso(),
      aviso({ estado: "confirmada", contraparte: "Tienda SA", fecha: new Date("2026-03-11") }),
      dudoso({ importe: 9000 }),
      dudoso({ resolucion: "no_contado", importe: null, fecha: new Date("x") }),
      aviso({ estado: "anulada" }),
      aviso({ estado: "devuelta", importe: 1000 }),
      dudoso({ estado: "rechazada" }),
    ];
    for (const a of variantes) {
      for (const b of variantes) {
        for (const c of variantes) {
          const esperado = de(a, b, c);
          for (const orden of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a], [a, a, b, c, c, b]]) expect(de(...orden)).toEqual(esperado);
        }
      }
    }
  });
});

describe("resolver: lo confiable manda, lo dudoso solo pide mirar", () => {
  const anulada = () => aviso({ estado: "anulada" });

  it.each([dudoso({ importe: 9000 }), dudoso({ resolucion: "no_contado" })])("un gasto no se degrada por un aviso dudoso", (ruido) => {
    expect(de(aviso(), ruido)).toMatchObject({ resolucion: "gasto", importe: 5000, revisar: true });
  });

  it.each([dudoso({ importe: 9000 }), dudoso({ importe: null }), aviso({ importe: 9000 })])("lo anulado no vuelve atrás con un aviso posterior", (despues) => {
    expect(de(aviso(), anulada(), despues)).toMatchObject({ estado: "anulada", resolucion: "no_contado" });
  });

  it("un rechazo sin cargo conocido sigue valiendo ante un cargo dudoso sin importe", () => {
    expect(de(aviso({ estado: "rechazada" }), dudoso({ importe: null }))).toMatchObject({ estado: "rechazada", resolucion: "no_contado" });
  });

  it("rechazado y después confirmado: no cuenta, pero se pregunta", () => {
    expect(de(aviso({ estado: "rechazada" }), aviso({ estado: "confirmada" }))).toMatchObject({ resolucion: "no_contado", revisar: true });
  });

  it("que falte la moneda no es otra cifra", () => {
    expect(de(aviso(), dudoso({ moneda: null }))).toMatchObject({ resolucion: "gasto", moneda: "PYG", revisar: false });
    expect(de(dudoso({ moneda: null }), anulada())).toMatchObject({ resolucion: "no_contado" });
  });

  it("el estado sale primero de lo confiable", () => {
    expect(de(aviso({ estado: "devuelta" }), dudoso({ estado: "rechazada" })).estado).toBe("devuelta");
    expect(de(aviso(), dudoso({ estado: "confirmada" })).estado).toBe("cargada");
  });
});
