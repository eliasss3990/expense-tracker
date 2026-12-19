import { describe, expect, it } from "vitest";
import { esCorreoConCodigo, sinElCodigo } from "../../src/interpretacion/codigos.js";

describe("esCorreoConCodigo", () => {
  it.each([
    ["Código de verificación", "Su código de verificación es 483920. No lo comparta con nadie."],
    ["Clave temporal", "Use la clave temporal: 7391 para ingresar a su banca en línea."],
    ["Your code", "Your verification code is 482910"],
    ["Security code", "Your one-time code: 55120938"],
    ["Contraseña de un solo uso", "Contraseña temporal: AB12CD"],
    ["Token", "Su token es 123456 y vence en 5 minutos"],
    ["PIN", "Su PIN nuevo es 4821"],
    ["Código", "Código: 904412"],
    ["Con espacio", "Su código es 483 920."],
    ["Con guion", "Su código es 483-920"],
    ["Para confirmar", "Ingrese este código para autorizar su operación: 483920"],
    ["Entre comillas", 'Su código es "483920"'],
    ["Con dos puntos", "El código de verificación es: 483920"],
    ["En inglés con dos puntos", "Your verification code is: 482910"],
    ["Contraseña temporal con es:", "Tu contraseña temporal es: AB12CD"],
    ["Contraseña en minúsculas", "Su contraseña temporal es: ab12cd34"],
    ["Será", "Su token será 123456"],
    ["Código antes", "483920 es su código de verificación"],
    ["Con un punto adentro", "Tu código de verificación (válido 10 min.) es 483920"],
    ["Con calificativo", "Código de acceso: 904412"],
    ["Con coma", "Su código es 483920, úselo ya"],
  ])("un aviso de clave se reconoce: %s", (asunto, texto) => {
    expect(esCorreoConCodigo(asunto, texto)).toBe(true);
  });

  it.each([
    ["Compra con tarjeta", "Compra por Gs. 150.000 en Tienda. Nro. de operación 98234101. Nunca comparta su contraseña o clave con nadie."],
    ["Transferencia recibida", "Transferencia por Gs. 5.000.000. Código de operación: 12345678"],
    ["Pago", "Pago de servicio ANDE por ₲ 230.000. Su código de pago es 5521098"],
    ["Purchase", "Your purchase of $19.99 was approved. Security code was verified: 123456"],
    ["Total", "Total: 45.000 Gs. Su pedido 889112 fue confirmado. Para su seguridad no comparta su clave."],
    ["Débito", "Débito de su cuenta por 80.000 Gs. Token de seguridad aplicado: 330291"],
    ["Confirmar con monto", "Para confirmar su compra de Gs. 150.000 su código es 483920"],
    ["PYG", "Compra en SUPER X por PYG 150.000. Código de autorización: 123456"],
    ["Monto:", "Monto: 150.000. Código de autorización: 123456"],
    ["Euros", "Total EUR 20,00. Código de pedido: AB12345"],
    ["Gs:", "Monto Gs: 150.000. Código de aprobación: 123456"],
    ["Importe en letras", "Importe 150000. Código de autorización es 123456"],
  ])("un aviso con un monto nunca se toma por una clave: %s", (asunto, texto) => {
    expect(esCorreoConCodigo(asunto, texto)).toBe(false);
  });

  it.each([
    ["Pedido en Shopping", "Tu pedido en Shopping del Sol fue recibido el 18/12/2026"],
    ["Ticket", "Gracias por visitar Shopping Multiplaza. Ticket 20481 del 18-12."],
    ["Pedido con código", "Gracias por tu pedido en Shopping China. Pedido N° PY48201 retiro en tienda"],
    ["Pinamar", "Reserva en Pinamar confirmada para el 2026"],
    ["Opinión", "Dejanos tu opinión: encuesta 20260"],
    ["Autorización sin monto", "Operación aprobada. Código de autorización: 123456. Gracias por usar nuestra tarjeta, compre con confianza en comercios adheridos de todo el país y consulte los beneficios vigentes en nuestra web."],
    ["Aprobación sin monto", "Su solicitud fue aprobada. El código de aprobación es 556120. Pase por la sucursal con su cédula de identidad para retirar la tarjeta durante la semana, de lunes a viernes en el horario de atención."],
    ["Transacción", "Su código de transacción es 77123455 y puede consultar el detalle completo en la banca en línea o en la aplicación del banco, donde también encontrará el comprobante en formato PDF para descargar."],
    ["Retiro", "Retiro de sucursal listo. Su número de retiro es 99120"],
    ["Depósito", "Depósito acreditado en su cuenta. Referencia 5551234"],
    ["Factura", "Factura 001-001-0004567 emitida. Clave de acceso SET 12345678901234567890"],
    ["Año", "Su código postal es 2026 y su cliente 4455"],
    ["Novedades", "Conocé nuestras promociones de este mes. Más información en la web."],
    ["Aviso de seguridad", "Recordá que nunca te pediremos tu contraseña por correo."],
    ["Contraseña", "Para cambiar su contraseña ingrese a la banca en línea."],
    ["Código postal", "Su dirección: código postal 1209, Asunción"],
    ["Código de cliente", "Su código de cliente es 889120. Gracias por elegirnos."],
    ["Código de barras", "Código de barras 7790001234567 para pagar en ventanilla"],
    ["Nada", ""],
  ])("lo que habla de otra cosa no se pierde: %s", (asunto, texto) => {
    expect(esCorreoConCodigo(asunto, texto)).toBe(false);
  });

  it("lo que deja de la clave es de quién era y el asunto, sin el código", () => {
    const rastro = sinElCodigo("Banco <a@b.example>", "Su código es 483920").toString();
    expect(rastro).toContain("From: Banco <a@b.example>");
    expect(rastro).toContain("Subject: Su código es 483920");
    expect(rastro).not.toMatch(/\n\n.*483920/s);
    expect(sinElCodigo("a\r\nBcc: x@y", "s\u0000").toString().split("\r\n").filter((l) => l.startsWith("Bcc"))).toEqual([]);
  });

  it("las palabras tienen que estar completas y el código pegado a ellas", () => {
    expect(esCorreoConCodigo("x", "Shopping 4821")).toBe(false);
    expect(esCorreoConCodigo("x", "pinche 4821")).toBe(false);
    expect(esCorreoConCodigo("Aviso", `Su código de seguridad está en la aplicación. ${"texto ".repeat(40)} Número de atención es 482910`)).toBe(false);
    expect(esCorreoConCodigo("x", "Su código es 4.839.201")).toBe(false);
  });

  it("revisa solo el principio y no se cuelga con texto enorme", () => {
    const t = Date.now();
    expect(esCorreoConCodigo("x", `${"código ".repeat(500_000)}es 1234`)).toBe(false);
    expect(Date.now() - t).toBeLessThan(500);
  });
});
