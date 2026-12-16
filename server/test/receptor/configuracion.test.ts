import { describe, expect, it } from "vitest";
import { leerConfiguracionDelReceptor } from "../../src/receptor/configuracion.js";

const MINIMO = { COLA_DIR: "/cola", ALIAS_FILE: "/alias", SMTP_NOMBRE: "gastos.test" };

describe("leerConfiguracionDelReceptor", () => {
  it("usa el puerto por defecto y sin certificado", () => {
    expect(leerConfiguracionDelReceptor(MINIMO)).toEqual({ puerto: 2525, carpetaDeCola: "/cola", archivoDeAlias: "/alias", nombre: "gastos.test" });
  });

  it.each(["COLA_DIR", "ALIAS_FILE", "SMTP_NOMBRE"])("exige %s", (nombre) => {
    expect(() => leerConfiguracionDelReceptor({ ...MINIMO, [nombre]: " " })).toThrow(nombre);
  });

  it.each(["0", "65536", "veinticinco"])("rechaza el puerto %j", (puerto) => {
    expect(() => leerConfiguracionDelReceptor({ ...MINIMO, SMTP_PORT: puerto })).toThrow(/SMTP_PORT/);
  });

  it("exige la clave y el certificado juntos", () => {
    expect(() => leerConfiguracionDelReceptor({ ...MINIMO, TLS_KEY_FILE: "/k" })).toThrow(/juntos/);
    expect(leerConfiguracionDelReceptor({ ...MINIMO, TLS_KEY_FILE: "/k", TLS_CERT_FILE: "/c" }).certificado).toEqual({ key: "/k", cert: "/c" });
  });
});
