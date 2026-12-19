import { describe, expect, it } from "vitest";
import { ESQUEMA_DEL_CORREO, leerLecturaDelCorreo } from "../../src/interpretacion/esquema.js";

const buena = { esMovimiento: true, estado: "cargada", direccion: "sale", tipo: "compra", importe: 150000, moneda: "pyg", fecha: "2026-03-10T14:05", numero: "A-1", contraparte: "Tienda", detalle: "compra" };

describe("leerLecturaDelCorreo", () => {
  it("lee lo bueno, con la fecha en la zona del titular y la moneda en mayúsculas", () => {
    expect(leerLecturaDelCorreo(buena, "America/Asuncion")).toMatchObject({ esMovimiento: true, importe: 150000, moneda: "PYG", numero: "A-1", fecha: new Date("2026-03-10T17:05:00Z") });
  });

  it("acepta los vacíos: null y texto vacío", () => {
    const r = leerLecturaDelCorreo({ ...buena, direccion: null, importe: null, moneda: null, fecha: null, numero: null, contraparte: "", detalle: "" }, "UTC");
    expect(r).toMatchObject({ direccion: null, importe: null, moneda: null, fecha: null, numero: null, contraparte: "" });
  });

  it("una fecha que no se entiende no tira abajo el resto", () => {
    expect(leerLecturaDelCorreo({ ...buena, fecha: "ayer a la tarde" }, "UTC")).toMatchObject({ fecha: null, importe: 150000 });
  });

  it.each([null, undefined, "x", 5, [], {}])("%j no es una lectura", (malo) => {
    expect(leerLecturaDelCorreo(malo, "UTC")).toBeUndefined();
  });

  it.each([
    ["esMovimiento como texto", { esMovimiento: "si" }],
    ["estado inventado", { estado: "pendiente" }],
    ["tipo inventado", { tipo: "otra cosa" }],
    ["dirección propia", { direccion: "propia" }],
    ["dirección en mayúsculas", { direccion: "SALE" }],
    ["importe como texto", { importe: "150.000" }],
    ["importe negativo", { importe: -5 }],
    ["importe infinito", { importe: Number.POSITIVE_INFINITY }],
    ["importe NaN", { importe: Number.NaN }],
    ["importe absurdo", { importe: 1e300 }],
    ["importe más grande que cualquier compra", { importe: 2e13 }],
    ["moneda enorme", { moneda: "x".repeat(50) }],
    ["fecha como número", { fecha: 20260310 }],
    ["contraparte como número", { contraparte: 5 }],
    ["detalle enorme", { detalle: "x".repeat(500) }],
    ["falta un campo", { numero: undefined }],
  ])("%s se rechaza", (_caso, cambio) => {
    expect(leerLecturaDelCorreo({ ...buena, ...cambio }, "UTC")).toBeUndefined();
  });

  it("los textos salen sin controles ni invisibles que engañan", () => {
    const r = leerLecturaDelCorreo({ ...buena, contraparte: "Tien\u202eda\u0007", detalle: "a\u200bb\nc" }, "UTC");
    expect(r?.contraparte).not.toMatch(/[\u202e\u0007]/);
    expect(r?.detalle).not.toContain("\n");
  });

  it("el esquema pedido es de los que el servicio acepta: sin referencias ni expresiones regulares, y con todo requerido", () => {
    const texto = JSON.stringify(ESQUEMA_DEL_CORREO);
    expect(texto).not.toMatch(/\$ref|pattern|format|\$async/);
    expect(new Set(ESQUEMA_DEL_CORREO.required)).toEqual(new Set(Object.keys(ESQUEMA_DEL_CORREO.properties)));
    expect(ESQUEMA_DEL_CORREO.additionalProperties).toBe(false);
    expect(texto.length).toBeLessThan(10_000);
  });
});
