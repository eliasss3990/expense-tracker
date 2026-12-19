import { describe, expect, it } from "vitest";
import { aInstante } from "../../src/interpretacion/fechas.js";

describe("aInstante", () => {
  it.each([
    ["2026-03-10T14:05", "America/Asuncion", "2026-03-10T17:05:00.000Z"],
    ["2026-03-10 14:05:30", "America/Asuncion", "2026-03-10T17:05:30.000Z"],
    ["2026-03-10", "America/Asuncion", "2026-03-10T15:00:00.000Z"],
    ["2026-03-10T14:05Z", "America/Asuncion", "2026-03-10T14:05:00.000Z"],
    ["2026-03-10T14:05-03:00", "UTC", "2026-03-10T17:05:00.000Z"],
    ["2026-03-10T14:05+0530", "UTC", "2026-03-10T08:35:00.000Z"],
    // Paraguay ya no cambia de hora: todo el año es UTC-3
    ["2026-07-01T09:00", "America/Asuncion", "2026-07-01T12:00:00.000Z"],
    ["2026-03-10T14:05:00.123", "UTC", "2026-03-10T14:05:00.000Z"],
    ["2026-01-15", "UTC", "2026-01-15T12:00:00.000Z"],
  ])("%s en %s", (texto, zona, esperado) => {
    expect(aInstante(texto, zona)?.toISOString()).toBe(esperado);
  });

  it.each(["", "ayer", "10/03/2026", "2026-13-01", "2026-02-31", "2026-04-31", "1999-12-31", "2101-01-01", "2026-03-10T25:00", "2026-03-10T10:61", "2026-03-10T10:00:61", "  ", "2026-03-10T10:00 junio", "9999-99-99"])("%j no se entiende", (texto) => {
    expect(aInstante(texto, "UTC")).toBeUndefined();
  });

  it("el cambio de hora de la zona no corre el día de una fecha sin hora", () => {
    for (const dia of ["2026-03-08", "2026-11-01", "2026-03-29", "2026-10-25"]) {
      expect(aInstante(dia, "America/New_York")?.toISOString().slice(0, 10)).toBe(dia);
      expect(aInstante(dia, "Europe/Madrid")?.toISOString().slice(0, 10)).toBe(dia);
    }
  });

  it("cuenta con espacios al principio y al final", () => {
    expect(aInstante("  2026-03-10  ", "UTC")?.toISOString()).toBe("2026-03-10T12:00:00.000Z");
  });
});
