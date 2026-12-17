import { beforeAll, describe, expect, it } from "vitest";
import { verificarFirma, type Resolver } from "../../src/correo/firma.js";
import { CABECERAS, claves, CORREO, firmar } from "./firmar.js";

describe("verificarFirma", () => {
  let banco: { privada: string; publica: string };
  let otro: { privada: string; publica: string };
  let firmado: string;
  const consultas: string[] = [];
  const resolver: Resolver = async (nombre) => {
    consultas.push(nombre);
    const clave = nombre.endsWith("banco.test") ? banco : otro;
    return [["v=DKIM1; k=rsa; p=" + clave.publica]];
  };
  const verificar = (texto: string, con: Resolver = resolver) => verificarFirma(Buffer.from(texto), con);
  const motivo = async (texto: string) => {
    const v = await verificar(texto);
    return v.estado === "valida" ? "VÁLIDA" : `${v.estado}: ${v.motivo}`;
  };

  beforeAll(async () => {
    banco = claves();
    otro = claves();
    firmado = await firmar(CORREO, banco.privada);
  });

  it("acepta un correo firmado por el dominio de su remitente", async () => {
    expect(await verificar(firmado)).toMatchObject({ estado: "valida", remitente: "avisos@banco.test", dominio: "banco.test" });
  });

  it.each([
    ["el importe", "45.000", "95.000"],
    ["el asunto", "Transferencia confirmada", "Transferencia recibida"],
    ["el destinatario", "persona@ejemplo.test", "victima@ejemplo.test"],
    ["la fecha", "1 Dec 2026", "9 Dec 2026"],
    ["el tipo de contenido", "text/plain", "text/html"],
  ])("rechaza si se cambia %s", async (_que, de, a) => {
    expect(await motivo(firmado.replace(de, a))).toMatch(/^sospechosa/);
  });

  it.each(["From: otro@banco.test", "To: otra@x.test", "Subject: otro", "Date: Wed, 2 Dec 2026 10:00:00 -0300", "Content-Type: text/html", "Content-Transfer-Encoding: base64"])(
    "rechaza una cabecera agregada arriba: %s",
    async (cabecera) => {
      expect(await motivo(`${cabecera}\r\n${firmado}`)).toMatch(/^sospechosa/);
    },
  );

  it("exige que la firma cubra from", async () => {
    // la librería no firma sin From: se saca de la lista de una firma hecha
    expect(await motivo(firmado.replace(/(h=[^;]*?)From:? ?/i, "$1"))).toMatch(/no cubre from/);
  });

  it.each(CABECERAS.filter((c) => c !== "from"))("exige que la firma cubra %s", async (falta) => {
    const sinUna = await firmar(CORREO, banco.privada, { cabeceras: CABECERAS.filter((c) => c !== falta) });
    expect(await motivo(sinUna)).toMatch(/no cubre/);
  });

  it("admite que no haya Content-Transfer-Encoding, pero no que se agregue después", async () => {
    const sin = CORREO.replace("Content-Transfer-Encoding: 7bit\r\n", "");
    const texto = await firmar(sin, banco.privada);
    expect((await verificar(texto)).estado).toBe("valida");
    expect(await motivo(texto.replace("\r\n\r\n", "\r\nContent-Transfer-Encoding: base64\r\n\r\n"))).toMatch(/^sospechosa/);
  });

  it("rechaza una firma de parte del cuerpo, con la que se puede agregar texto", async () => {
    const parcial = await firmar(CORREO, banco.privada, { largo: 10 });
    expect(parcial).toMatch(/l=10/);
    expect(await motivo(`${parcial}Monto a enviar: Gs. 9.999.999\r\n`)).toMatch(/solo parte/);
  });

  it("rechaza rsa-sha1 y claves cortas", async () => {
    expect(await motivo(await firmar(CORREO, banco.privada, { algoritmo: "rsa-sha1" }))).toMatch(/^sospechosa/);
    const corta = claves(768);
    const texto = await firmar(CORREO, corta.privada);
    const r = await verificar(texto, async () => [["v=DKIM1; k=rsa; p=" + corta.publica]]);
    expect(r.estado).toBe("sospechosa");
  });

  it("una firma válida de otro dominio no sirve, y su DNS ni se consulta", async () => {
    consultas.length = 0;
    const ajeno = await firmar(CORREO, otro.privada, { dominio: "atacante.test" });
    expect(await motivo(ajeno)).toMatch(/sin firma del dominio/);
    expect(consultas).toEqual([]);
  });

  it.each(["sub.banco.test", "banco.test.atacante.test", "xbanco.test"])("no vale una firma de %s", async (dominio) => {
    expect(await motivo(await firmar(CORREO, otro.privada, { dominio }))).toMatch(/sin firma del dominio/);
  });

  it("con dos firmas, exige la del dominio del remitente y solo consulta esa", async () => {
    consultas.length = 0;
    const doble = await firmar(firmado, otro.privada, { dominio: "intermediario.test" });
    expect((await verificar(doble)).estado).toBe("valida");
    expect(consultas).toEqual(["s._domainkey.banco.test"]);
  });

  it("una firma falsa puesta delante no tapa a la buena", async () => {
    const falsa = (await firmar(CORREO, otro.privada)).slice(0, -CORREO.length);
    const soloBanco: Resolver = async () => [["v=DKIM1; k=rsa; p=" + banco.publica]];
    expect((await verificar(falsa + firmado, soloBanco)).estado).toBe("valida");
  });

  it.each([
    ["dos direcciones en From", "From: a@banco.test, b@otro.test"],
    ["ninguna dirección", "From: Banco Ejemplo"],
    ["un dominio sin punto", "From: a@localhost"],
    ["dos arrobas", "From: a@x.test@banco.test"],
  ])("rechaza %s", async (_caso, from) => {
    expect(await motivo(await firmar(CORREO.replace("From: Banco Ejemplo <avisos@banco.test>", from), banco.privada))).toBe("sospechosa: el remitente no es una sola dirección");
  });

  it("un nombre que parece una dirección del banco no engaña sobre el dominio", async () => {
    const texto = await firmar(CORREO.replace("From: Banco Ejemplo <avisos@banco.test>", 'From: "avisos@banco.test" <malo@atacante.test>'), banco.privada);
    expect(await motivo(texto)).toMatch(/sin firma del dominio/);
  });

  it.each([
    ["sin cuerpo", "From: a@banco.test"],
    ["con saltos sueltos", "From: a@banco.test\n\nhola"],
    ["con un salto suelto dentro de una cabecera", "From: a@banco.test\nTo: b@x.test\r\n\r\nhola"],
    ["vacío", ""],
    ["binario", "\u0000\u0001\u0002\r\n\r\n"],
  ])("rechaza algo que no es un correo: %s", async (_caso, texto) => {
    expect((await verificar(texto)).estado).toBe("sospechosa");
  });

  it("si el DNS no responde pide reintentar, no lo da por falso", async () => {
    const caido: Resolver = async () => {
      throw Object.assign(new Error("x"), { code: "ESERVFAIL" });
    };
    expect((await verificar(firmado, caido)).estado).toBe("reintentar");
  });

  it("si el dominio no publica la clave, es sospechoso", async () => {
    const sinClave: Resolver = async () => {
      throw Object.assign(new Error("x"), { code: "ENOTFOUND" });
    };
    expect((await verificar(firmado, sinClave)).estado).toBe("sospechosa");
  });

  it("la huella no cambia al agregar cabeceras sin firmar, y sí con otro contenido", async () => {
    const huella = async (t: string) => {
      const v = await verificar(t);
      return v.estado === "valida" ? v.huella : v.motivo;
    };
    const original = await huella(firmado);
    expect(await huella(`Message-ID: <otro@x>\r\nReceived: por aqui\r\n${firmado}`)).toBe(original);
    expect(await huella(await firmar(CORREO.replace("45.000", "46.000"), banco.privada))).not.toBe(original);
  });

  it("con dos From dice que el remitente no es uno solo", async () => {
    expect(await motivo(`From: otro@banco.test\r\n${firmado}`)).toBe("sospechosa: el remitente no es una sola dirección");
  });

  it("si una firma del dominio no sirve, prueba con la siguiente", async () => {
    const parcial = (await firmar(CORREO, banco.privada, { largo: 10 })).slice(0, -CORREO.length);
    expect((await verificar(parcial + firmado)).estado).toBe("valida");
  });

  it("no cuenta una firma con una etiqueta repetida", async () => {
    expect(await motivo(firmado.replace("d=banco.test;", "d=banco.test; d=banco.test;"))).toBe("sospechosa: sin firma del dominio del remitente");
  });
});
