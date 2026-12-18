import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abrirBase, VERSION_DEL_ESQUEMA } from "../../src/buzon/base.js";
import { Buzon, MAX_POR_ENTREGA, type AvisoRecibido } from "../../src/buzon/buzon.js";
import type { AvisoDeOperacion } from "../../src/decision/operacion.js";

const operacion: AvisoDeOperacion = { estado: "cargada", resolucion: "gasto", confiable: true, importe: 5000, moneda: "PYG", fecha: new Date("2026-03-10T12:00:00Z"), contraparte: "Tienda", detalle: "" };
let contador = 0;
const aviso = (cambios: Partial<AvisoRecibido> = {}, op: Partial<AvisoDeOperacion> = {}): AvisoRecibido => ({
  fuente: "banco@ejemplo.example",
  numero: "A-1",
  huella: `h${++contador}`,
  aviso: { ...operacion, ...op },
  tipo: "compra",
  direccion: "sale",
  categoria: null,
  motivos: [],
  verificado: true,
  ...cambios,
});

describe("Buzon", () => {
  let carpeta: string;
  let db: ReturnType<typeof abrirBase>;
  let buzon: Buzon;

  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "buzon-"));
    db = abrirBase(join(carpeta, "base.db"));
    buzon = new Buzon(db);
  });
  afterEach(() => {
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });
  const todo = (usuario = "u1") => buzon.entregar(usuario, 0).movimientos;

  it("entrega lo guardado con su versión", () => {
    expect(buzon.guardar("u1", aviso())).toBe(true);
    expect(todo()).toMatchObject([{ version: 1, decision: "gasto", importe: 5000, fecha: "2026-03-10T12:00:00.000Z", operacion: "A-1", revisar: false }]);
  });

  it("el mismo correo dos veces no cuenta dos ni cambia la versión", () => {
    const uno = aviso();
    buzon.guardar("u1", uno);
    expect(buzon.guardar("u1", uno)).toBe(false);
    expect(todo()).toMatchObject([{ version: 1 }]);
  });

  it("otro aviso de la misma operación la actualiza, y solo si cambia sube la versión", () => {
    buzon.guardar("u1", aviso());
    buzon.guardar("u1", aviso({ numero: " A-1 " }));
    expect(todo()).toMatchObject([{ version: 1 }]);
    buzon.guardar("u1", aviso({}, { estado: "anulada" }));
    expect(todo()).toMatchObject([{ version: 2, decision: "no_contado", estado: "anulada" }]);
  });

  it("desde la versión N solo llega lo nuevo", () => {
    buzon.guardar("u1", aviso());
    buzon.guardar("u1", aviso({ numero: "A-2" }));
    expect(buzon.entregar("u1", 1)).toMatchObject({ hasta: 2, hayMas: false, movimientos: [{ operacion: "A-2" }] });
    expect(buzon.entregar("u1", 2)).toMatchObject({ hasta: 2, movimientos: [] });
  });

  it("sin número, cada correo es su operación; y de otra fuente con el mismo número, también", () => {
    buzon.guardar("u1", aviso({ numero: null }));
    buzon.guardar("u1", aviso({ numero: "  " }));
    buzon.guardar("u1", aviso({ fuente: "tienda@ejemplo.example" }));
    buzon.guardar("u1", aviso());
    expect(todo()).toHaveLength(4);
  });

  it("cada usuario ve lo suyo, con su propia numeración", () => {
    const uno = aviso();
    buzon.guardar("u1", uno);
    expect(buzon.guardar("u2", uno)).toBe(true);
    expect(todo("u2")).toMatchObject([{ version: 1 }]);
    expect(todo("u2")[0]?.id).not.toBe(todo("u1")[0]?.id);
    expect(todo("u3")).toEqual([]);
  });

  it("los datos no dependen del orden en que llegaron los avisos", () => {
    const a = aviso({ tipo: "compra", categoria: "x", motivos: ["sin_numero"] }, { confiable: false, resolucion: "candidato" });
    const b = aviso({ tipo: "pago", categoria: "y" });
    buzon.guardar("u1", a);
    buzon.guardar("u1", b);
    buzon.guardar("u2", b);
    buzon.guardar("u2", a);
    const sinId = (u: string) => todo(u).map(({ id: _id, version: _version, ...resto }) => resto);
    expect(sinId("u1")).toEqual(sinId("u2"));
    expect(sinId("u1")[0]).toMatchObject({ tipo: "pago", categoria: "y", motivos: ["sin_numero"] });
  });

  it("entrega por partes", () => {
    for (let i = 0; i <= MAX_POR_ENTREGA; i++) buzon.guardar("u1", aviso({ numero: `n${i}` }));
    const primera = buzon.entregar("u1", 0);
    expect(primera).toMatchObject({ hayMas: true, hasta: MAX_POR_ENTREGA });
    expect(buzon.entregar("u1", primera.hasta)).toMatchObject({ hayMas: false, movimientos: [{ operacion: `n${MAX_POR_ENTREGA}` }] });
  });

  it("solo se confirma lo entregado y en la época actual", () => {
    buzon.guardar("u1", aviso());
    const { epoca } = buzon.entregar("u1", 1);
    expect(buzon.confirmar("u1", epoca, 1)).toBe(false);
    buzon.entregar("u1", 0);
    expect(buzon.confirmar("u1", "otra", 1)).toBe(false);
    for (const hasta of [2, -1, 0.5, Number.NaN]) expect(buzon.confirmar("u1", epoca, hasta)).toBe(false);
    expect(buzon.confirmar("u2", epoca, 1)).toBe(false);
    expect(buzon.confirmar("u1", epoca, 1)).toBe(true);
    expect(buzon.confirmar("u1", epoca, 1)).toBe(true);
    expect(buzon.confirmar("u1", epoca, 0)).toBe(true);
  });

  it("una fecha inválida no rompe y queda vacía", () => {
    buzon.guardar("u1", aviso({}, { fecha: new Date("x") }));
    expect(todo()).toMatchObject([{ fecha: null }]);
  });

  it("si falla a mitad no queda el aviso sin su movimiento", () => {
    db.exec("CREATE TRIGGER falla BEFORE INSERT ON movimiento BEGIN SELECT RAISE(ABORT, 'disco'); END");
    const uno = aviso();
    expect(() => buzon.guardar("u1", uno)).toThrow(/disco/);
    db.exec("DROP TRIGGER falla");
    expect(buzon.guardar("u1", uno)).toBe(true);
    expect(todo()).toHaveLength(1);
  });

  it("al reabrir conserva todo y la época", () => {
    buzon.guardar("u1", aviso());
    const { epoca } = buzon.entregar("u1", 0);
    db.close();
    db = abrirBase(join(carpeta, "base.db"));
    buzon = new Buzon(db);
    expect(buzon.entregar("u1", 0)).toMatchObject({ epoca, movimientos: [{ version: 1 }] });
  });

  it("no abre una base de una versión más nueva", () => {
    db.exec(`PRAGMA user_version = ${VERSION_DEL_ESQUEMA + 1}`);
    expect(() => abrirBase(join(carpeta, "base.db"))).toThrow(/versión/);
  });

  const dia = (d: number) => new Date(Date.UTC(2026, 2, d, 12));
  const resumen = (u = "u1") => todo(u).map((m) => `${m.decision} ${m.importe} ${m.verificado}`).sort();

  it("el mismo número un mes después es otra operación, y se pregunta", () => {
    buzon.guardar("u1", aviso({}, { fecha: dia(10) }));
    buzon.guardar("u1", aviso({}, { fecha: dia(40) }));
    expect(todo()).toMatchObject([{ decision: "gasto", revisar: false }, { decision: "candidato", revisar: true }]);
  });

  it("los dos lados de una transferencia no se funden", () => {
    buzon.guardar("u1", aviso({ direccion: "sale" }));
    buzon.guardar("u1", aviso({ direccion: "entra" }, { resolucion: "no_contado" }));
    expect(todo()).toHaveLength(2);
  });

  it("un correo sin verificar no toca a uno verificado con su mismo número", () => {
    buzon.guardar("u1", aviso({}, { confiable: false, resolucion: "candidato" }));
    buzon.guardar("u1", aviso({ verificado: false }, { confiable: false, resolucion: "candidato", importe: 900_000 }));
    expect(resumen()).toEqual(["candidato 5000 true", "candidato 900000 false"]);
  });

  it("una anulación llega a su cargo aunque sea de otro día, y la del cargo repetido elige por importe", () => {
    buzon.guardar("u1", aviso({}, { fecha: dia(1), importe: 100 }));
    buzon.guardar("u1", aviso({}, { fecha: dia(20), importe: 200 }));
    buzon.guardar("u1", aviso({}, { fecha: dia(25), importe: 100, estado: "anulada" }));
    expect(todo().map((m) => [m.importe, m.estado])).toEqual([[200, "cargada"], [100, "anulada"]]);
  });

  it("los datos salen del cargo, no de la devolución, y lo vacío no pisa", () => {
    for (const huella of ["0", "z"]) {
      const u = `u-${huella}`;
      buzon.guardar(u, aviso({ categoria: "x" }, { confiable: false, resolucion: "candidato" }));
      buzon.guardar(u, aviso({ huella, direccion: "entra", tipo: "devolucion", categoria: null }, { estado: "devuelta", confiable: false, importe: 10 }));
      buzon.guardar(u, aviso({ huella: `${huella}2`, direccion: null }, { confiable: false, resolucion: "candidato" }));
      expect(todo(u)).toMatchObject([{ direccion: "sale", tipo: "compra", categoria: "x" }]);
    }
  });

  it("tras restaurar, la época nueva obliga a bajar todo; un cursor adelantado o roto, también", () => {
    buzon.guardar("u1", aviso());
    const { epoca } = buzon.entregar("u1", 0);
    buzon.cambiarEpoca();
    expect(buzon.confirmar("u1", epoca, 1)).toBe(false);
    for (const desde of [99, -1, Number.NaN, 0.5]) expect(buzon.entregar("u1", desde)).toMatchObject({ hasta: 1, movimientos: [{ version: 1 }] });
  });

  it("recalcular todo solo sube la versión de lo que cambia", () => {
    buzon.guardar("u1", aviso());
    db.exec("UPDATE movimiento SET datos = json_set(datos, '$.importe', 1)");
    buzon.recalcularTodo();
    expect(todo()).toMatchObject([{ version: 2, importe: 5000 }]);
    buzon.recalcularTodo();
    expect(todo()).toMatchObject([{ version: 2 }]);
  });

  it("la base no la leen otras cuentas", () => {
    for (const archivo of ["base.db", "base.db-wal"]) expect(statSync(join(carpeta, archivo)).mode & 0o077).toBe(0);
  });

  it.each([
    ["cargo, devolución parcial de otro, y ese otro", [[200, "cargada", 1], [100, "devuelta", 12], [300, "cargada", 10]]],
    ["tres cargos encadenados", [[100, "cargada", 1], [100, "cargada", 3], [100, "cargada", 2]]],
    ["anulación antes que su cargo", [[100, "anulada", 3], [100, "cargada", 1], [100, "cargada", 2]]],
  ] as const)("%s: se ve lo mismo en cualquier orden", (_caso, datos) => {
    const avisos = datos.map(([importe, estado, d], i) => aviso({ huella: `o${i}` }, { importe, estado, fecha: dia(d) }));
    const vistas = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((orden, n) => {
      for (const i of orden) buzon.guardar(`u${n}`, avisos[i] as AvisoRecibido);
      // lo que quedó sin avisos sigue ahí como no contado: no suma
      // cuál de dos cargos repetidos cuenta lo decide cuál estaba ya registrado: se compara sin eso
      return todo(`u${n}`).filter((m) => m.decision !== "no_contado" || m.estado !== "cargada").map((m) => `${m.decision === "gasto" ? "candidato" : m.decision} ${m.estado} ${m.importe}`).sort();
    });
    for (const vista of vistas) expect(vista).toEqual(vistas[0]);
  });

  it("con la época vieja se baja todo aunque el cursor parezca posible", () => {
    buzon.guardar("u1", aviso());
    buzon.guardar("u1", aviso({ numero: "A-2" }));
    const { epoca } = buzon.entregar("u1", 0);
    expect(buzon.entregar("u1", 2, epoca).movimientos).toEqual([]);
    buzon.cambiarEpoca();
    expect(buzon.entregar("u1", 1, epoca).movimientos).toHaveLength(2);
  });

  it("un aviso con fecha anterior que llega tarde no degrada al gasto ya registrado", () => {
    buzon.guardar("u1", aviso({ huella: "m2" }, { fecha: dia(5) }));
    buzon.guardar("u1", aviso({ huella: "m1" }, { fecha: dia(1) }));
    const porImporte = todo().map((m) => [m.fecha?.slice(8, 10), m.decision, m.revisar]);
    expect(porImporte).toContainEqual(["05", "gasto", false]);
    expect(porImporte).toContainEqual(["01", "candidato", true]);
  });

  it("al repartir de nuevo, el movimiento editado queda con el grupo que más lo tenía", () => {
    buzon.guardar("u1", aviso({ huella: "a" }, { fecha: dia(5) }));
    buzon.guardar("u1", aviso({ huella: "b" }, { fecha: dia(5) }));
    const antes = todo()[0]?.id;
    // otro aviso, más viejo, parte el grupo en dos
    buzon.guardar("u1", aviso({ huella: "c" }, { fecha: dia(5), importe: 777 }));
    buzon.guardar("u1", aviso({ huella: "d" }, { fecha: dia(1) }));
    expect(todo().find((m) => m.fecha?.startsWith("2026-03-05") && m.importe === 5000)?.id).toBe(antes);
  });

  it("si la época cambia mientras se arma la entrega, no se mezclan versiones de una con la época de la otra", () => {
    buzon.guardar("u1", aviso({ huella: "x1" }));
    buzon.guardar("u1", aviso({ huella: "x2", numero: "B" }));
    const { epoca: vieja } = buzon.entregar("u1", 0);
    let llamadas = 0;
    const real = (buzon as unknown as { epoca(): string }).epoca.bind(buzon);
    // la segunda vez que se mira, alguien restauró una copia
    (buzon as unknown as { epoca(): string }).epoca = () => {
      llamadas += 1;
      if (llamadas === 2) buzon.cambiarEpoca();
      return real();
    };
    const entrega = buzon.entregar("u1", 2, vieja);
    expect(entrega.epoca).not.toBe(vieja);
    // con la época nueva el cursor viejo no vale: se entrega todo
    expect(entrega.movimientos).toHaveLength(2);
    expect(buzon.confirmar("u1", vieja, 2)).toBe(false);
    expect(buzon.confirmar("u1", entrega.epoca, 2)).toBe(true);
  });
});
