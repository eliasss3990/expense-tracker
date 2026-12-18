import { describe, expect, it } from "vitest";
import { agrupar, type Agrupable } from "../../src/buzon/agrupar.js";

const hora = (h: number) => new Date(Date.UTC(2026, 2, 1, h)).toISOString();
type Aviso = Agrupable["aviso"];
const a = (huella: string, aviso: Partial<Aviso> = {}, mas: Partial<Agrupable> = {}): Agrupable => ({
  huella,
  verificado: true,
  direccion: "sale",
  aviso: { estado: "cargada", confiable: true, importe: 100, moneda: "PYG", fecha: hora(0), ...aviso },
  ...mas,
});
const reparto = (...avisos: Agrupable[]) =>
  agrupar(avisos)
    .map((g) => `${g.avisos.map((x) => x.huella).sort().join("+")}${g.repetido ? " repetido" : ""}${g.dudoso ? " dudoso" : ""}`)
    .sort();

function permutaciones<T>(lista: readonly T[]): T[][] {
  return lista.length <= 1 ? [[...lista]] : lista.flatMap((x, i) => permutaciones([...lista.slice(0, i), ...lista.slice(i + 1)]).map((resto) => [x, ...resto]));
}

describe("agrupar", () => {
  it("el mismo pago avisado dos veces es uno", () => {
    expect(reparto(a("1"), a("2", { estado: "confirmada", fecha: hora(2) }))).toEqual(["1+2"]);
  });

  it.each([
    ["otro importe", { importe: 200 }, {}],
    ["otra moneda", { moneda: "USD" }, {}],
    ["un mes después", { fecha: hora(30 * 24) }, {}],
    ["el otro lado", {}, { direccion: "entra" as const }],
  ])("con %s es otra operación, repetida", (_caso, cambio, mas) => {
    expect(reparto(a("1"), a("2", cambio, mas))).toEqual(["1", "2 repetido"]);
  });

  it("no se encadenan de a un día", () => {
    expect(reparto(a("1"), a("2", { fecha: hora(20) }), a("3", { fecha: hora(40) }))).toEqual(["1+2", "3 repetido"]);
  });

  it("uno sin fecha no junta dos meses", () => {
    expect(reparto(a("1"), a("2", { fecha: null }), a("3", { fecha: hora(30 * 24) }))).toEqual(["1", "2 repetido", "3 repetido"]);
    expect(reparto(a("1"), a("2", { fecha: null }))).toEqual(["1+2"]);
  });

  it("sin verificar va aparte y no vuelve repetido a lo verificado", () => {
    expect(reparto(a("0", {}, { verificado: false }), a("1"))).toEqual(["0", "1"]);
  });

  it("cada anulación va a un cargo distinto, y con dos posibles se pregunta", () => {
    const anulada = (h: string, horas: number) => a(h, { estado: "anulada", fecha: hora(horas) });
    const cargos = [a("1"), a("2", { fecha: hora(30 * 24) })];
    expect(reparto(...cargos, anulada("x", 31 * 24))).toEqual(["1+x dudoso", "2 repetido"]);
    expect(reparto(...cargos, anulada("x", 31 * 24), anulada("y", 32 * 24))).toEqual(["1+x dudoso", "2+y repetido"]);
    expect(reparto(...cargos, anulada("x", 5))).toEqual(["1+x", "2 repetido"]);
  });

  it("una devolución es del lado que salió, y puede ser de una parte", () => {
    const vuelve = a("x", { estado: "devuelta", importe: 40, fecha: hora(5) }, { direccion: "entra" });
    expect(reparto(a("1"), a("2", {}, { direccion: "entra" }), vuelve)).toContain("1+x");
  });

  it("anulaciones sin cargo se juntan por importe", () => {
    expect(reparto(a("x", { estado: "anulada" }), a("y", { estado: "rechazada" }), a("z", { estado: "anulada", importe: 5 }))).toEqual(["x+y", "z"]);
  });

  it("el orden de llegada no cambia nada", () => {
    const juntos = [
      [a("1"), a("2", { fecha: hora(30) }), a("3", { fecha: hora(15) }), a("x", { estado: "anulada", fecha: hora(31) }), a("4", { fecha: null })],
      [a("1"), a("2", { importe: 200 }), a("x", { estado: "devuelta", importe: 100 }), a("y", { estado: "anulada", importe: 200 }), a("0", {}, { verificado: false })],
      [a("1", { importe: null }), a("2"), a("3", { importe: 200 }), a("4", { moneda: null }), a("x", { estado: "anulada", fecha: null })],
    ];
    for (const avisos of juntos) {
      const esperado = reparto(...avisos);
      for (const orden of permutaciones(avisos)) expect(reparto(...orden)).toEqual(esperado);
    }
  });

  it("una anulación fechada un poco antes que su cargo no queda suelta", () => {
    expect(reparto(a("1", { fecha: hora(12) }), a("x", { estado: "rechazada", fecha: hora(0) }))).toEqual(["1+x"]);
    expect(reparto(a("1", { fecha: null }), a("x", { estado: "rechazada", fecha: hora(0) }))).toEqual(["1+x"]);
    expect(reparto(a("1"), a("x", { estado: "rechazada", fecha: null }))).toEqual(["1+x"]);
  });

  it("con dos cargos posibles se pregunta por el primero, el que cuenta", () => {
    const cargos = [a("1"), a("2", { fecha: hora(3 * 24) })];
    expect(reparto(...cargos, a("x", { estado: "anulada", fecha: hora(4 * 24) }))).toEqual(["1+x dudoso", "2 repetido"]);
  });

  it("una anulación sin su cargo, habiendo otros avisos con el número, se pregunta", () => {
    expect(reparto(a("1", {}, { verificado: false }), a("x", { estado: "anulada" }))).toEqual(["1", "x dudoso"]);
    expect(reparto(a("x", { estado: "anulada" }))).toEqual(["x"]);
  });
});
