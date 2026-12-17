import { createHash, createSign } from "node:crypto";

/** Arma la firma a mano, para poder escribir las etiquetas que una librería nunca escribiría. */
export function forjar(correo: string, clavePrivada: string, etiquetas: string, cubiertas = "from:to:subject:date:content-type:content-transfer-encoding"): string {
  const fin = correo.indexOf("\r\n\r\n");
  const cabeceras = correo.slice(0, fin).split("\r\n");
  const cuerpo = correo.slice(fin + 4).replace(/(\r\n)*$/, "\r\n");
  const relajada = (linea: string) => {
    const dos = linea.indexOf(":");
    return `${linea.slice(0, dos).toLowerCase()}:${linea.slice(dos + 1).replace(/[ \t]+/g, " ").trim()}`;
  };
  const relajado = cuerpo.split("\r\n").map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, "")).join("\r\n");
  const bh = createHash("sha256").update(relajado, "latin1").digest("base64");
  const valor = Buffer.from(` v=1; a=rsa-sha256; c=relaxed/relaxed; ${etiquetas}; h=${cubiertas}; bh=${bh}; b=`, "utf8").toString("latin1");
  let datos = "";
  for (const nombre of cubiertas.split(":")) {
    const linea = cabeceras.find((c) => c.toLowerCase().startsWith(`${nombre}:`));
    if (linea) datos += `${relajada(linea)}\r\n`;
  }
  datos += relajada(`DKIM-Signature:${valor}`);
  const firma = createSign("sha256").update(datos, "latin1").sign(clavePrivada, "base64");
  return `DKIM-Signature:${valor}${firma}\r\n${correo}`;
}
