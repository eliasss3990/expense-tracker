/**
 * Reconoce los correos que traen un código o una clave de un solo uso (de verificación, de acceso). Esos no se
 * mandan a la IA ni se guarda lo que dicen. Se equivoca hacia no detectar: confundir un aviso de gasto con uno de
 * estos lo sacaría del camino, así que (1) las palabras van completas, (2) el código tiene que venir pegado a la
 * palabra, (3) un correo con un monto nunca se toma por uno de estos, y (4) lo detectado no se borra del todo: queda
 * en «descartados» con el asunto y el remitente, para que un error se vea.
 */

const LETRA = String.raw`\p{L}\p{N}`;
// palabras que por sí solas hablan de seguridad
const SEGURAS = String.raw`(?:clave|contrase[ñn]a|pin|token|otp|passcode|password)`;
// «código» solo vale con un calificativo de seguridad, o en un correo muy corto (los de clave lo son)
// y nunca los códigos de otra cosa («postal», «de autorización», «de pedido»…): son datos de un comprobante, no una clave
const DE_OTRA_COSA = String.raw`(?!\s+(?:postal|de\s+(?:barras|cliente|comercio|operaci[oó]n|referencia|pago|[aá]rea|pa[ií]s|ciudad|sucursal|cuenta|autorizaci[oó]n|aprobaci[oó]n|transacci[oó]n|comprobante|pedido|reserva|seguimiento|rastreo|factura|producto|art[ií]culo|orden|promoci[oó]n|descuento|cup[oó]n)))`;
const CODIGO_DE_SEGURIDAD = String.raw`c[oó]digo(?:\s+(?:de\s+)?(?:verificaci[oó]n|seguridad|acceso|confirmaci[oó]n|[uú]nico|un\s+solo\s+uso|temporal|din[aá]mico|autenticaci[oó]n)|${DE_OTRA_COSA})`;
const EN_INGLES = String.raw`(?:verification|security|one[- ]time|access|authentication)\s+code`;
const PALABRAS = new RegExp(String.raw`(?<![${LETRA}])(?:${CODIGO_DE_SEGURIDAD}|${SEGURAS}|${EN_INGLES})(?![${LETRA}])`, "giu");
// entre la palabra y el código: algo corto, y un «es», «is», «será», dos puntos o un igual (con el «:» opcional después de «es»)
const CONECTOR = new RegExp(String.raw`^[^\n:=]{0,60}?(?:(?<![${LETRA}])(?:es|is|ser[aá]|will be)(?![${LETRA}])\s*:?|[:=])\s*[«"'(\[]?\s*`, "iu");
// un código: de 4 a 8 cifras (también en dos grupos: «483 920», «483-920») o letras y cifras mezcladas de 5 a 10 caracteres
const CODIGO = /^(?:\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{5,10})(?![\dA-Za-z]|[.,]\d)/;
// «483920 es su código de verificación»
const CODIGO_ANTES = new RegExp(String.raw`(?<![\dA-Za-z.,])(?:\d{3,4}[ -]\d{3,4}|\d{4,8})\s+(?:es|is)\s+(?:su|tu|your|el|the)\s+[^\n.]{0,30}?(?:${CODIGO_DE_SEGURIDAD}|${SEGURAS}|${EN_INGLES})(?![${LETRA}])`, "iu");
// un monto: una moneda pegada a una cifra, o una palabra de importe seguida de una cifra
const MONEDAS = String.raw`(?:gs\.?:?|₲|€|\busd\b|\beur\b|\bpyg\b|\bbrl\b|\bars\b|us\$|r\$|\$|guaran[ií]es|d[oó]lares|euros?)`;
const MONTO = new RegExp(String.raw`(?:${MONEDAS}\s*\d|\d(?:[\d.,]*\d)?\s*(?:gs\b\.?|₲|€|\busd\b|\beur\b|\bpyg\b|guaran[ií]es|d[oó]lares|euros?)|\b(?:monto|importe|total|amount|saldo)\b[^\n\d]{0,20}\d)`, "iu");
const VENTANA = 90;
const MAX_REVISADO = 4000;
/** Un correo de clave es corto: «su código es 483920» en un texto largo es otra cosa. */
const MAX_PARA_CODIGO_SIN_CALIFICATIVO = 600;

export function esCorreoConCodigo(asunto: string, texto: string): boolean {
  const revisado = `${asunto}\n${texto}`.slice(0, MAX_REVISADO);
  if (MONTO.test(revisado)) return false;
  if (CODIGO_ANTES.test(revisado)) return true;
  const corto = revisado.length <= MAX_PARA_CODIGO_SIN_CALIFICATIVO;
  for (const m of revisado.matchAll(PALABRAS)) {
    // «código» a secas, sin un calificativo de seguridad, solo en un correo corto
    if (/^c[oó]digo$/i.test(m[0]) && !corto) continue;
    const despues = revisado.slice(m.index + m[0].length, m.index + m[0].length + VENTANA);
    const conector = CONECTOR.exec(despues);
    if (conector && CODIGO.test(despues.slice(conector[0].length))) return true;
  }
  return false;
}

/** Lo único que se guarda de uno de estos: de quién era y el asunto, sin el contenido. */
export function sinElCodigo(remitente: string, asunto: string): Buffer {
  const limpio = (t: string): string => t.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 200);
  return Buffer.from(`From: ${limpio(remitente)}\r\nSubject: ${limpio(asunto)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n(se omitió el contenido: parecía un código o una clave de seguridad)\r\n`);
}
