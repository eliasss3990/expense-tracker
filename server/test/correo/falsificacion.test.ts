import { beforeAll, describe, expect, it } from "vitest";
import { verificarFirma, type Resolver } from "../../src/correo/firma.js";
import { claves, CORREO, firmar } from "./firmar.js";
import { forjar } from "./forjar.js";

describe("verificarFirma ante falsificaciones con una clave propia", () => {
  let banco: { privada: string; publica: string };
  let malo: { privada: string; publica: string };
  const consultas: string[] = [];
  const resolver: Resolver = async (nombre) => {
    consultas.push(nombre);
    const clave = nombre.endsWith("._domainkey.banco.test") ? banco : malo;
    return [["v=DKIM1; k=rsa; p=" + clave.publica]];
  };
  const verificar = (texto: string, recibido?: number) => {
    consultas.length = 0;
    return verificarFirma(Buffer.from(texto, "latin1"), resolver, recibido);
  };
  beforeAll(() => {
    banco = claves();
    malo = claves();
  });

  it("el método de la prueba es bueno: el banco firmando a mano vale", async () => {
    expect((await verificar(forjar(CORREO, banco.privada, "d=banco.test; s=s"))).estado).toBe("valida");
  });

  it.each([
    ["una D= en mayúscula", "d=banco.test; s=s; D=atacante.test"],
    ["D= y S= en mayúscula", "d=banco.test; s=s; D=atacante.test; S=x"],
    ["un espacio ideográfico delante de d=", "d=banco.test; s=s; \u3000d=atacante.test"],
    ["un espacio tipográfico delante de d=", "d=banco.test; s=s; \u2003d=atacante.test"],
    ["un espacio de no separación delante de d=", "d=banco.test; s=s; \u00a0d=atacante.test"],
    ["el dominio propio antes y una D= del banco", "d=atacante.test; s=s; D=banco.test"],
  ])("no acepta un correo firmado por otro que usa %s", async (_truco, etiquetas) => {
    const v = await verificar(forjar(CORREO, malo.privada, etiquetas));
    expect(v.estado).toBe("sospechosa");
  });

  it("no acepta un tope de cuerpo escondido en mayúscula", async () => {
    const v = await verificar(forjar(CORREO, banco.privada, "d=banco.test; s=s; L=10"));
    expect(v.estado).toBe("sospechosa");
  });

  it("no acepta una lista de cabeceras escondida en mayúscula", async () => {
    const v = await verificar(forjar(CORREO, banco.privada, "d=banco.test; s=s; H=from", "from:to:subject:date:content-type:content-transfer-encoding"));
    expect(v.estado).toBe("sospechosa");
  });

  it("no consulta otro nombre aunque el correo lo pida con firmas ARC", async () => {
    const arc = "ARC-Seal: i=1; a=rsa-sha256; cv=none; d=atacante.test; s=espia; b=AAAA\r\nARC-Message-Signature: i=1; a=rsa-sha256; d=atacante.test; s=espia; h=from; bh=AAAA; b=AAAA\r\nARC-Authentication-Results: i=1; x\r\n";
    const v = await verificar(arc + (await firmar(CORREO, banco.privada)));
    expect(v.estado).toBe("valida");
    expect(consultas).toEqual(["s._domainkey.banco.test"]);
  });

  it("la huella es la misma sea cual sea la firma del banco que se use", async () => {
    const uno = (await firmar(CORREO, banco.privada, { selector: "s1" })).slice(0, -CORREO.length);
    const dos = (await firmar(CORREO, banco.privada, { selector: "s2" })).slice(0, -CORREO.length);
    const huellas = await Promise.all(
      [uno + dos + CORREO, dos + uno + CORREO, uno + CORREO, dos + CORREO].map(async (t) => {
        const v = await verificar(t);
        return v.estado === "valida" ? v.huella : v.motivo;
      }),
    );
    expect(new Set(huellas).size).toBe(1);
  });

  it("una firma que venció después de la llegada sigue valiendo", async () => {
    const hora = 3600;
    const ahora = Math.floor(Date.now() / 1000);
    const texto = forjar(CORREO, banco.privada, `d=banco.test; s=s; t=${ahora - 3 * hora}; x=${ahora - hora}`);
    expect((await verificar(texto, (ahora - 2 * hora) * 1000)).estado).toBe("valida");
    expect((await verificar(texto)).estado).toBe("sospechosa");
  });

  it("no acepta que se agregue Content-Disposition a un correo auténtico", async () => {
    const texto = await firmar(CORREO, banco.privada);
    expect((await verificar(`Content-Disposition: attachment; filename=x.txt\r\n${texto}`)).estado).toBe("sospechosa");
  });

  it("ningún carácter raro alrededor del nombre de la etiqueta cuela la firma de otro", async () => {
    const codigos = [...Array(256).keys(), 0x1680, 0x180e, ...Array.from({ length: 16 }, (_, i) => 0x2000 + i), 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x3000, 0xfeff];
    const aceptados: string[] = [];
    for (const codigo of codigos) {
      const c = String.fromCodePoint(codigo);
      if (c === ";" || c === "=") continue;
      for (const truco of [`${c}d=atacante.test`, `d${c}=atacante.test`, `${c}D=atacante.test`, `d=${c}atacante.test`]) {
        const v = await verificar(forjar(CORREO, malo.privada, `d=banco.test; s=s; ${truco}`));
        if (v.estado === "valida") aceptados.push(`U+${codigo.toString(16)} ${JSON.stringify(truco)}`);
      }
    }
    expect(aceptados).toEqual([]);
  }, 120_000);

  it("la huella no cambia con lo que la firma tolera en los saltos y espacios", async () => {
    const texto = await firmar(CORREO, banco.privada);
    const fin = texto.indexOf("\r\n\r\n") + 4;
    const cabeza = texto.slice(0, fin);
    const cuerpo = texto.slice(fin);
    const variantes = [texto, cabeza + cuerpo.replace(/\r\n/g, "\n"), cabeza + cuerpo.replace("\r\n", "\n"), cabeza + cuerpo.replace(/\r\n$/, " "), cabeza + cuerpo.replace(/\r\n$/, "\t\r\n\r\n\r\n"), cabeza + cuerpo.replace("a enviar", "a \t enviar")];
    const huellas = new Set<string>();
    for (const variante of variantes) {
      const v = await verificar(variante);
      if (v.estado === "valida") huellas.add(v.huella);
    }
    expect(huellas.size).toBe(1);
  });

  it.each(["dkim-signature", "arc-authentication-results"])("acepta un correo cuya firma también cubre %s", async (extra) => {
    const previa = extra === "dkim-signature" ? (await firmar(CORREO, malo.privada, { dominio: "atacante.test" })).slice(0, -CORREO.length) : "ARC-Authentication-Results: i=1; mx.x.test; dkim=pass\r\n";
    const texto = await firmar(previa + CORREO, banco.privada, { cabeceras: ["from", "to", "subject", "date", "content-type", "content-transfer-encoding", extra] });
    expect((await verificar(texto)).estado).toBe("valida");
  });

  it("firmas basura con el dominio del banco puestas delante no tapan a la buena", async () => {
    const texto = await firmar(CORREO, banco.privada);
    const basura = Array.from({ length: 6 }, (_, i) => `DKIM-Signature: v=1; a=rsa-sha256; d=banco.test; s=s; h=from:to:subject:date:content-type:content-transfer-encoding; bh=AAAA; b=AAA${i}\r\n`).join("");
    expect((await verificar(basura + texto)).estado).toBe("valida");
  });

  // Antes: una expresión cuadrática dejaba el proceso bloqueado minutos con un solo correo
  it.each([
    ["miles de espacios en una etiqueta", () => `DKIM-Signature: x${"\r\n".concat(" ".repeat(900)).repeat(200)}y=1\r\n${CORREO}`],
    ["miles de líneas vacías antes del último texto", () => `${CORREO}${"\r\n".repeat(200_000)}x\r\n`],
    ["una línea de cientos de miles de espacios", () => `${CORREO}${" ".repeat(500_000)}x\r\n`],
  ])("no se cuelga con %s", async (_caso, armar) => {
    const texto = await firmar(armar(), banco.privada);
    const inicio = Date.now();
    await verificar(texto);
    expect(Date.now() - inicio).toBeLessThan(3000);
  }, 20_000);

  it("con demasiadas firmas del dominio no verifica ninguna", async () => {
    const texto = await firmar(CORREO, banco.privada);
    const una = texto.slice(0, -CORREO.length);
    const v = await verificar(una.repeat(21) + CORREO);
    expect(v).toEqual({ estado: "sospechosa", motivo: "demasiadas firmas del dominio" });
    expect(consultas).toEqual([]);
  });
});
