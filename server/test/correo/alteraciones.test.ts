import { describe, expect, it } from "vitest";
import { verificarFirma, type Resolver } from "../../src/correo/firma.js";
import { claves, CORREO, firmar } from "./firmar.js";

/** Lo que se va a leer del mensaje, tolerando lo que la firma tolera (espacios). */
function visible(texto: string): string {
  const fin = texto.indexOf("\r\n\r\n");
  const lineas = texto.slice(0, fin).replace(/\r\n[ \t]+/g, " ").split("\r\n");
  const de = (nombre: string) =>
    lineas
      .map((l) => new RegExp(`^${nombre}[ \\t]*:(.*)$`, "i").exec(l)?.[1])
      .filter((v) => v !== undefined)
      .map((v) => v.replace(/[ \t]+/g, " ").trim());
  const cuerpo = texto.slice(fin + 4).replace(/[ \t]+/g, " ").replace(/ \r\n/g, "\r\n").replace(/(\r\n)+$/, "");
  return JSON.stringify([de("from"), de("to"), de("subject"), de("date"), de("content-type"), de("content-transfer-encoding"), cuerpo]);
}

describe("verificarFirma ante mensajes alterados al azar", () => {
  it("nunca acepta uno cuyo contenido cambió, ni falla", async () => {
    const k = claves();
    const resolver: Resolver = async () => [["v=DKIM1; k=rsa; p=" + k.publica]];
    const firmado = await firmar(CORREO, k.privada);
    const original = visible(firmado);
    let semilla = 12345;
    const azar = (n: number) => (semilla = (semilla * 1103515245 + 12345) % 2147483648) % n;
    const piezas = [" ", "\t", "\r\n", "\n", "\r", "x", "0", ";", "=", ":", "@", "<", ">", '"', "(", "\0", "ñ", "\r\n ", "From: z@banco.test\r\n", "; l=5", "DKIM-Signature: v=1; d=banco.test\r\n"];
    const autentico = await verificarFirma(Buffer.from(firmado, "latin1"), resolver);
    const huella = autentico.estado === "valida" ? autentico.huella : "";
    let validos = 0;
    for (let i = 0; i < 1500; i++) {
      let t = firmado;
      for (let cambio = azar(3); cambio >= 0; cambio--) {
        const p = azar(t.length);
        const pieza = piezas[azar(piezas.length)]!;
        const tipo = azar(4);
        if (tipo === 0) t = t.slice(0, p) + pieza + t.slice(p);
        else if (tipo === 1) t = t.slice(0, p) + t.slice(p + 1 + azar(8));
        else if (tipo === 2) t = t.slice(0, p) + pieza + t.slice(p + 1);
        else t += pieza.repeat(1 + azar(5));
      }
      const veredicto = await verificarFirma(Buffer.from(t, "latin1"), resolver);
      if (veredicto.estado !== "valida") continue;
      validos++;
      expect(visible(t), JSON.stringify(t)).toBe(original);
      // el mismo contenido tiene que reconocerse como el mismo correo
      expect(veredicto.huella, JSON.stringify(t)).toBe(huella);
    }
    // si nada fuera válido, la comprobación de arriba no habría probado nada
    expect(validos).toBeGreaterThan(50);
  }, 60_000);
});
