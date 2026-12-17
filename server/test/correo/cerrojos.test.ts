import { describe, expect, it } from "vitest";
import { partirMensaje } from "../../src/correo/cabeceras.js";
import { cabecerasAVerificar, cubre, soloDelDominio, type Comprobado } from "../../src/correo/firma.js";

// Cada defensa por separado: en el recorrido completo otra la tapa, y así no se sabría si funciona
const mensaje = partirMensaje(Buffer.from("From: a@banco.test\r\nTo: b@x.test\r\nSubject: s\r\nDate: hoy\r\nContent-Type: text/plain\r\nContent-Disposition: inline\r\n\r\nx\r\n"))!;
const completo: Comprobado = { status: { result: "pass" }, signingDomain: "Banco.Test", signingHeaders: { keys: "From: To: Subject: Date: Content-Type: Content-Disposition" } };

describe("cubre", () => {
  it("acepta lo verificado con el dominio del remitente y todas las cabeceras", () => {
    expect(cubre(completo, mensaje, "banco.test")).toBe(true);
  });

  it.each<[string, Partial<Comprobado>]>([
    ["con otro dominio", { signingDomain: "atacante.test" }],
    ["sin decir con qué dominio", { signingDomain: "" }],
    ["sin una cabecera obligatoria", { signingHeaders: { keys: "From: To: Date: Content-Type: Content-Disposition" } }],
    ["sin una opcional que el mensaje trae", { signingHeaders: { keys: "From: To: Subject: Date: Content-Type" } }],
    ["sin decir qué cubrió", { signingHeaders: {} }],
  ])("no acepta lo verificado %s", (_caso, cambio) => {
    expect(cubre({ ...completo, ...cambio }, mensaje, "banco.test")).toBe(false);
  });
});

describe("soloDelDominio", () => {
  const resolver = soloDelDominio(async (nombre) => `respuesta de ${nombre}`, "banco.test");

  it("deja pasar las claves del dominio", async () => {
    expect(await resolver("s1._domainkey.banco.test", "TXT")).toContain("s1._domainkey");
  });

  it.each(["s._domainkey.atacante.test", "s._domainkey.banco.test.atacante.test", "s._domainkey.xbanco.test", "banco.test", "s._domainkey.sub.banco.test"])(
    "no consulta %s",
    async (nombre) => {
      await expect(resolver(nombre, "TXT")).rejects.toMatchObject({ code: "ENOTFOUND" });
    },
  );
});

describe("cabecerasAVerificar", () => {
  const de = (texto: string) => partirMensaje(Buffer.from(texto))!.cabeceras;

  it("deja las firmas del remitente y saca las de otros y las ARC", () => {
    const c = de("ARC-Seal: a\r\nDKIM-Signature: d=otro; h=from\r\nDKIM-Signature: d=banco; h=from\r\nARC-Message-Signature: b\r\nFrom: a@b.co\r\n\r\nx");
    expect(cabecerasAVerificar(c, [c[2]!]).map((x) => x.crudo.trim())).toEqual(["DKIM-Signature: d=banco; h=from", "From: a@b.co"]);
  });

  it("conserva las que la firma del remitente cubre", () => {
    const c = de("ARC-Authentication-Results: a\r\nDKIM-Signature: d=otro; h=from\r\nDKIM-Signature: d=banco; h=from:DKIM-Signature:ARC-Authentication-Results\r\nFrom: a@b.co\r\n\r\nx");
    expect(cabecerasAVerificar(c, [c[2]!])).toHaveLength(4);
  });
});
