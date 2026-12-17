import { describe, expect, it } from "vitest";
import { decidir, type Aviso, type LecturaDePlantilla } from "../../src/decision/tabla.js";

const recibido = new Date("2026-03-10T12:00:00Z");
const DIA = 24 * 60 * 60 * 1000;
type Movimiento = Extract<LecturaDePlantilla, { tipo: "movimiento" }>;

const movimiento: Movimiento = { tipo: "movimiento", estado: "cargada", direccion: "sale", titular: true, aCuentaPropiaSinCargar: false, importe: 5000, moneda: "PYG", numero: "A-1", fecha: recibido };
const ia = { esMovimiento: true, direccion: "sale" as const, importe: 5000 };
const bueno: Aviso = {
  firma: "valida",
  fuente: "automatico",
  plantilla: movimiento,
  ia,
  dirigidoAlTitular: true,
  recibido,
};
const con = (cambios: Partial<Aviso>) => decidir({ ...bueno, ...cambios });
const conPlantilla = (cambios: Partial<Movimiento>, mas: Partial<Aviso> = {}) => con({ plantilla: { ...movimiento, ...cambios }, ...mas });
const antes = (ms: number) => new Date(recibido.getTime() - ms);

describe("decidir", () => {
  it("con todo en orden es un gasto", () => {
    expect(decidir(bueno)).toEqual({ tipo: "gasto", motivos: [] });
  });

  it("sin firma válida de una fuente dada de alta: sospechoso", () => {
    for (const fuente of ["automatico", "observacion"] as const) {
      expect(con({ firma: "sospechosa", fuente })).toEqual({ tipo: "sospechoso", motivos: ["firma_no_valida"] });
    }
  });

  it("un remitente desconocido es candidato aunque haya plantilla, y sin firma queda marcado", () => {
    expect(con({ fuente: undefined })).toEqual({ tipo: "candidato", motivos: ["fuente_desconocida"] });
    expect(con({ fuente: undefined, firma: "sospechosa" })).toEqual({ tipo: "candidato", motivos: ["fuente_desconocida", "sin_verificar"] });
  });

  it("de una fuente bloqueada se descarta, firmado o no", () => {
    expect(con({ fuente: "bloqueada" }).tipo).toBe("descartado");
    expect(con({ fuente: "bloqueada", firma: "sospechosa" }).tipo).toBe("descartado");
  });

  it("sin respuesta de la IA es candidato, aunque la plantilla diga que no cuenta", () => {
    for (const plantilla of [movimiento, { ...movimiento, direccion: "entra" as const }, { tipo: "no_es_movimiento" as const }]) {
      expect(con({ ia: null, plantilla })).toEqual({ tipo: "candidato", motivos: ["ia_no_valida"] });
    }
  });

  it("observando una fuente nada queda sin contar ni se registra", () => {
    const fuente = "observacion" as const;
    expect(conPlantilla({ direccion: "entra" }, { fuente, ia: { ...ia, direccion: null } })).toEqual({ tipo: "candidato", motivos: ["fuente_en_observacion", "entra"] });
    expect(con({ fuente, plantilla: { tipo: "no_es_movimiento" }, ia: { ...ia, esMovimiento: false } }).tipo).toBe("candidato");
  });

  it.each(["rechazada", "anulada", "devuelta"] as const)("una operación %s nunca es gasto, y solo se aplica sola si pasa los controles", (estado) => {
    expect(conPlantilla({ estado })).toEqual({ tipo: "anulacion", motivos: [] });
    expect(conPlantilla({ estado, numero: null })).toEqual({ tipo: "anulacion", motivos: ["sin_numero"] });
  });

  it("una compra confirmada se registra igual que una cargada", () => {
    expect(conPlantilla({ estado: "confirmada" }).tipo).toBe("gasto");
  });

  it.each(["sale", "propia"] as const)("a una cuenta propia sin cargar (%s): candidato", (direccion) => {
    expect(conPlantilla({ direccion, aCuentaPropiaSinCargar: true }, { ia: { ...ia, direccion } })).toEqual({ tipo: "candidato", motivos: ["a_cuenta_propia_sin_cargar"] });
  });

  it.each([
    ["otra moneda", { moneda: "USD" }],
    ["moneda ilegible", { moneda: null }],
  ])("%s: candidato", (_caso, cambios) => {
    expect(conPlantilla(cambios)).toEqual({ tipo: "candidato", motivos: ["otra_moneda"] });
  });

  it.each([
    ["fuente en observación", { fuente: "observacion" as const }, "fuente_en_observacion"],
    ["sin plantilla", { plantilla: undefined }, "sin_plantilla"],
    ["la IA dice que no es", { ia: { ...ia, esMovimiento: false } }, "la_ia_dice_que_no_es"],
    ["la IA lee otro importe", { ia: { ...ia, importe: 50_000 } }, "importe_no_coincide"],
    ["la IA no lee importe", { ia: { ...ia, importe: null } }, "importe_no_coincide"],
    ["la IA lee que entra", { ia: { ...ia, direccion: "entra" as const } }, "direccion_no_coincide"],
    ["la IA no sabe la dirección", { ia: { ...ia, direccion: null } }, "direccion_no_coincide"],
    ["dirigido a otro", { dirigidoAlTitular: false }, "no_dirigido_al_titular"],
  ])("%s: candidato", (_caso, cambios, motivo) => {
    expect(con(cambios)).toEqual({ tipo: "candidato", motivos: [motivo] });
  });

  it.each([
    ["no nombra al titular", { titular: false }, "no_nombra_al_titular"],
    ["sin número", { numero: null }, "sin_numero"],
    ["número en blanco", { numero: "  " }, "sin_numero"],
    ["sin fecha", { fecha: null }, "sin_fecha"],
    ["fecha ilegible", { fecha: new Date("x") }, "fecha_fuera_de_plazo"],
    ["operación vieja", { fecha: antes(7 * DIA + 1) }, "fecha_fuera_de_plazo"],
    ["operación futura", { fecha: antes(-DIA - 1) }, "fecha_fuera_de_plazo"],
  ])("%s: candidato", (_caso, cambios, motivo) => {
    expect(conPlantilla(cambios)).toEqual({ tipo: "candidato", motivos: [motivo] });
  });

  it.each([null, 0, -5000, 9.99, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY])("importe %s: nunca gasto, aunque la IA diga lo mismo", (importe) => {
    expect(conPlantilla({ importe }, { ia: { ...ia, importe } })).toEqual({ tipo: "candidato", motivos: ["sin_importe"] });
  });

  it("los bordes del plazo cuentan", () => {
    expect(conPlantilla({ fecha: antes(7 * DIA) }).tipo).toBe("gasto");
    expect(conPlantilla({ fecha: antes(-DIA) }).tipo).toBe("gasto");
  });

  it("junta todos los motivos", () => {
    expect(conPlantilla({ numero: null, titular: false }, { fuente: "observacion" }).motivos).toEqual(["fuente_en_observacion", "no_nombra_al_titular", "sin_numero"]);
  });

  it.each([
    ["entra", "entra"],
    ["propia", "entre_cuentas_propias"],
  ] as const)("si %s según la plantilla no cuenta, salvo que la IA lea otra cosa", (direccion, motivo) => {
    expect(conPlantilla({ direccion }, { ia: { ...ia, direccion } })).toEqual({ tipo: "no_contado", motivos: [motivo] });
    expect(conPlantilla({ direccion }, { ia: { ...ia, direccion: null } }).tipo).toBe("no_contado");
    expect(conPlantilla({ direccion }).motivos).toContain("direccion_no_coincide");
  });

  it("si la IA sola dice que entra o que es propia, no alcanza para no contarlo", () => {
    for (const direccion of ["entra", "propia"] as const) {
      expect(con({ plantilla: undefined, ia: { ...ia, direccion } }).tipo).toBe("candidato");
    }
  });

  it("la plantilla dice que no es un movimiento: no cuenta, salvo que la IA vea uno", () => {
    const plantilla = { tipo: "no_es_movimiento" } as const;
    expect(con({ plantilla, ia: { esMovimiento: false, direccion: null, importe: null } })).toEqual({ tipo: "no_contado", motivos: ["la_plantilla_dice_que_no_es"] });
    expect(con({ plantilla })).toEqual({ tipo: "candidato", motivos: ["la_plantilla_dice_que_no_es", "la_ia_ve_un_movimiento"] });
  });
});

describe("decidir: anulaciones y lecturas dudosas", () => {
  const entra = { ...ia, direccion: "entra" as const };

  it("una devolución es una anulación aunque el dinero entre", () => {
    expect(conPlantilla({ estado: "devuelta", direccion: "entra" }, { ia: entra })).toEqual({ tipo: "anulacion", motivos: [] });
    expect(conPlantilla({ estado: "devuelta", direccion: "entra" }, { ia: { ...ia, direccion: null } })).toEqual({ tipo: "anulacion", motivos: ["direccion_no_coincide"] });
    expect(conPlantilla({ estado: "devuelta", direccion: "entra" }, { ia: entra, fuente: "observacion" })).toEqual({ tipo: "anulacion", motivos: ["fuente_en_observacion"] });
  });

  it("sin respuesta de la IA, un rechazo sigue siendo anulación y no un cargo para aceptar", () => {
    expect(conPlantilla({ estado: "rechazada" }, { ia: null })).toEqual({ tipo: "anulacion", motivos: ["ia_no_valida"] });
  });

  it("dinero que entra a una cuenta sin cargar no se ofrece como gasto", () => {
    expect(conPlantilla({ direccion: "entra", aCuentaPropiaSinCargar: true }, { ia: entra })).toEqual({ tipo: "no_contado", motivos: ["entra"] });
  });

  it("un correo que la plantilla no reconoce es candidato aunque la IA no vea nada", () => {
    const vacia = { esMovimiento: false, direccion: null, importe: null };
    expect(con({ plantilla: { tipo: "no_reconocido" }, ia: vacia })).toEqual({ tipo: "candidato", motivos: ["no_reconocido"] });
  });

  it.each([{ direccion: "sale" as const }, { importe: 150_000 }])("una IA que niega el movimiento pero lee %o no confirma nada", (lectura) => {
    const contradictoria = { esMovimiento: false, direccion: null, importe: null, ...lectura };
    expect(con({ plantilla: { tipo: "no_es_movimiento" }, ia: contradictoria }).tipo).toBe("candidato");
  });
});
