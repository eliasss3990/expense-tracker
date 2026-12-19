/**
 * Corre dentro de un proceso aparte (ver analizador.ts): lee un correo por la entrada, lo convierte en texto y
 * escribe un JSON por la salida. No tiene permiso para leer archivos (salvo sus dependencias), abrir procesos ni usar la red.
 * Recibe por argumentos lo máximo que acepta de entrada (bytes) y lo máximo que devuelve de texto (caracteres).
 */
import { convert, type HtmlToTextOptions } from "html-to-text";
import { simpleParser } from "mailparser";

const MAX_BYTES_DE_CORREO = Number(process.argv[2]);
const MAX_TEXTO_DE_SALIDA = Number(process.argv[3]);
/** Un aviso de un banco pesa decenas de KB; más que esto es un correo armado para cansar al conversor. */
const MAX_HTML = 120_000;
/** Lo que pone el conversor donde cortó por sus límites: único, para poder saber que cortó. */
const MARCA_DE_CORTE = "\uE000CORTE\uE000";
const MAX_ADJUNTOS = 20;

/**
 * Lo que una persona no ve. Los estilos se normalizan antes (minúsculas, sin espacios, entre «;») para que
 * «display : none» y «DISPLAY:NONE» sean lo mismo, y cada regla se busca entre «;» para que `font-size:0.875rem`
 * no se confunda con `font-size:0`.
 */
const UNIDADES = ["", "px", "pt", "em", "rem", "%", "ex", "ch"];
const CERO = (propiedad: string): string[] => UNIDADES.map((u) => `;${propiedad}:0${u};`);
const REGLAS_OCULTAS = [";display:none;", ";visibility:hidden;", ";mso-hide:all;", ";opacity:0;", ";opacity:0.0;", ...CERO("font-size"), ...CERO("max-height"), ...CERO("height"), ...CERO("max-width"), ...CERO("width"), ";left:-9999px;", ";text-indent:-9999px;"];
const OCULTOS = ["[hidden]", ...REGLAS_OCULTAS.map((r) => `[style*="${r}"]`)];

function normalizarEstilos(html: string): string {
  return html.replaceAll(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/gi, (_t, _c, doble: string | undefined, simple: string | undefined) => {
    const normal = (doble ?? simple ?? "").toLowerCase().replaceAll(/\s+/g, "").replaceAll(/!important/g, "");
    return `style=";${normal};"`;
  });
}

/** Un salto de línea dentro de una celda sigue siendo de la misma celda. La búsqueda mira solo los primeros 3000 caracteres de cada una. */
const unirSaltosDeCelda = (html: string): string =>
  html.replaceAll(/(<(td|th)\b[^>]*>)((?:(?!<\/?(?:td|th)\b)[\s\S]){0,3000})/gi, (_t, abre: string, _c, dentro: string) => `${abre}${dentro.replaceAll(/<br\s*\/?>/gi, " ")}`);

/** Los avisos de un banco son tablas de rótulo y valor: cada celda separada de la siguiente, sin direcciones de enlaces ni imágenes. */
const OPCIONES_DE_HTML: HtmlToTextOptions = {
  wordwrap: false,
  limits: { maxInputLength: MAX_HTML, maxDepth: 100, maxChildNodes: 400, maxBaseElements: 1, ellipsis: MARCA_DE_CORTE },
  selectors: [
    { selector: "a", options: { ignoreHref: true } },
    ...["img", "script", "style", "template", "noscript", "textarea", "title", "head"].map((selector) => ({ selector, format: "skip" })),
    ...OCULTOS.map((selector) => ({ selector, format: "skip" })),
    { selector: "table", format: "dataTable", options: { colSpacing: 3, rowSpacing: 0, uppercaseHeaderCells: false } },
  ],
};

async function leerEntrada(): Promise<Buffer> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const parte of process.stdin) {
    total += (parte as Buffer).length;
    if (!(total <= MAX_BYTES_DE_CORREO)) throw new Error("entrada demasiado grande");
    partes.push(parte as Buffer);
  }
  return Buffer.concat(partes);
}

/** Las columnas de una tabla quedan separadas por 3 o más espacios: se marcan, para que no se confundan con el texto. */
const marcarColumnas = (texto: string): string => texto.replaceAll(/ {3,}/g, " | ");
type Direcciones = { value: { address?: string | undefined }[] } | { value: { address?: string | undefined }[] }[] | undefined;
const direcciones = (campo: Direcciones): string[] =>
  (campo === undefined ? [] : (Array.isArray(campo) ? campo : [campo]).flatMap((c) => c.value))
    .flatMap((a) => (a.address === undefined ? [] : [a.address.toLowerCase().slice(0, 320)]))
    .slice(0, 20);
const recortar = (texto: string, max: number): string => texto.slice(0, max).toWellFormed();

try {
  const correo = await simpleParser(await leerEntrada(), {
    skipImageLinks: true,
    skipTextToHtml: true,
    skipTextLinks: true,
    // la conversión de HTML a texto la hago yo, para controlar cómo salen las tablas
    skipHtmlToText: true,
  });
  const html = typeof correo.html === "string" ? correo.html : "";
  const convertido = html === "" ? "" : convert(unirSaltosDeCelda(normalizarEstilos(html.slice(0, MAX_HTML))), OPCIONES_DE_HTML);
  const cortoElConversor = convertido.includes(MARCA_DE_CORTE);
  const deHtml = marcarColumnas(convertido.replaceAll(MARCA_DE_CORTE, " … "));
  // si del HTML no queda nada (solo imágenes, o todo oculto), vale el texto plano
  const completo = deHtml.replaceAll("…", "").trim() === "" ? (correo.text ?? "") : deHtml;
  const to = correo.to === undefined ? "" : Array.isArray(correo.to) ? correo.to.map((a) => a.text).join(", ") : correo.to.text;
  const salida = {
    asunto: recortar(correo.subject ?? "", 500),
    de: recortar(correo.from?.text ?? "", 500),
    para: recortar(to, 1000),
    // las direcciones tal como las entiende el lector del correo, no sacadas del texto a ojo
    deDirecciones: direcciones(correo.from),
    paraDirecciones: direcciones(correo.to),
    texto: recortar(completo, MAX_TEXTO_DE_SALIDA),
    // se cortó algo: el HTML era más grande de lo que se convierte, el conversor llegó a sus límites, o el texto era más largo de lo que se devuelve
    recortado: html.length > MAX_HTML || cortoElConversor || completo.length > MAX_TEXTO_DE_SALIDA,
    adjuntos: correo.attachments.slice(0, MAX_ADJUNTOS).map((a) => ({ nombre: recortar(a.filename ?? "", 100), tipo: recortar(a.contentType, 60), tamano: a.size })),
  };
  process.stdout.write(JSON.stringify(salida));
} catch {
  // sin el mensaje: podría traer pedazos del correo
  process.exitCode = 3;
}
