import { describe, expect, it, vi } from "vitest";
import { verificarFirma } from "../../src/correo/firma.js";

const resultado = vi.hoisted(() => ({ actual: {} as Record<string, unknown> }));
// la librería aprueba; lo que dice haber verificado lo decide cada prueba
vi.mock("mailauth", () => ({ dkimVerify: async () => ({ results: [{ status: { result: "pass" }, signature: "x", ...resultado.actual }] }) }));

const CORREO =
  "DKIM-Signature: v=1; d=banco.test; s=s; h=from:to:subject:date:content-type; b=x\r\nFrom: a@banco.test\r\nTo: b@x.test\r\nSubject: s\r\nDate: hoy\r\nContent-Type: text/plain\r\n\r\nx\r\n";
const TODAS = { keys: "From: To: Subject: Date: Content-Type" };
const verificar = () => verificarFirma(Buffer.from(CORREO));

describe("verificarFirma no se fía solo de su propia lectura de la firma", () => {
  it("acepta lo que coincide", async () => {
    resultado.actual = { signingDomain: "banco.test", signingHeaders: TODAS };
    expect((await verificar()).estado).toBe("valida");
  });

  it.each<[string, Record<string, unknown>]>([
    ["es de otro dominio", { signingDomain: "atacante.test", signingHeaders: TODAS }],
    ["no cubrió el asunto", { signingDomain: "banco.test", signingHeaders: { keys: "From: To: Date: Content-Type" } }],
    ["es de una firma que no está en el correo", { signingDomain: "banco.test", signingHeaders: TODAS, signature: "otra" }],
  ])("rechaza si lo que la librería verificó %s", async (_caso, actual) => {
    resultado.actual = actual;
    expect((await verificar()).estado).toBe("sospechosa");
  });
});
