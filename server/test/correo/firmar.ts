import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";

export function claves(bits = 2048): { privada: string; publica: string } {
  const k = generateKeyPairSync("rsa", { modulusLength: bits, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  return { privada: k.privateKey, publica: k.publicKey.toString("base64") };
}

export const CABECERAS = ["from", "to", "subject", "date", "content-type", "content-transfer-encoding"];

export const CORREO = [
  "From: Banco Ejemplo <avisos@banco.test>",
  "To: persona@ejemplo.test",
  "Subject: Transferencia confirmada",
  "Date: Tue, 1 Dec 2026 10:00:00 -0300",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: 7bit",
  "",
  "Monto a enviar: Gs. 45.000",
  "",
].join("\r\n");

export async function firmar(
  mensaje: string,
  privada: string,
  opciones: { dominio?: string; cabeceras?: readonly string[]; algoritmo?: string; largo?: number; selector?: string } = {},
): Promise<string> {
  const { signatures, errors } = await dkimSign(Buffer.from(mensaje), {
    signatureData: [
      {
        signingDomain: opciones.dominio ?? "banco.test",
        selector: opciones.selector ?? "s",
        privateKey: privada,
        algorithm: opciones.algoritmo ?? "rsa-sha256",
        ...(opciones.largo !== undefined && { maxBodyLength: opciones.largo }),
      },
    ],
    headerList: [...(opciones.cabeceras ?? CABECERAS)],
  } as never);
  if (errors?.length) throw new Error(`no se pudo firmar: ${JSON.stringify(errors)}`);
  return signatures + mensaje;
}
