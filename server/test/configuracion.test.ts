import { describe, expect, it } from "vitest";
import { leerConfiguracion } from "../src/configuracion.js";

describe("leerConfiguracion", () => {
  it("usa los valores por defecto", () => {
    expect(leerConfiguracion({ DATA_DIR: "/data" })).toEqual({ puerto: 8096, carpetaDeDatos: "/data", nivelDeLog: "info" });
  });

  it("exige la carpeta de datos", () => {
    expect(() => leerConfiguracion({})).toThrow(/DATA_DIR/);
    expect(() => leerConfiguracion({ DATA_DIR: "  " })).toThrow(/DATA_DIR/);
  });

  it.each(["0", "65536", "-1", "80a", "", "8 0"])("rechaza el puerto %j", (puerto) => {
    expect(() => leerConfiguracion({ DATA_DIR: "/data", PORT: puerto })).toThrow(/PORT/);
  });

  it("acepta el puerto con espacios alrededor", () => {
    expect(leerConfiguracion({ DATA_DIR: "/data", PORT: " 9000 " }).puerto).toBe(9000);
  });

  it("rechaza un nivel de log desconocido", () => {
    expect(() => leerConfiguracion({ DATA_DIR: "/data", LOG_LEVEL: "ruidoso" })).toThrow(/LOG_LEVEL/);
  });

  it.each(["", "  ", "INFO", "Debug"])("acepta LOG_LEVEL %j sin distinguir mayúsculas ni vacío", (nivel) => {
    expect(leerConfiguracion({ DATA_DIR: "/data", LOG_LEVEL: nivel }).nivelDeLog).toBe(nivel.trim().toLowerCase() || "info");
  });
});
