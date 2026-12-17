import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import tls, { connect as cifrar } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ColaDeCorreos } from "../../src/cola/colaDeCorreos.js";
import { Alias } from "../../src/receptor/alias.js";
import { crearReceptor, type OpcionesDelReceptor } from "../../src/receptor/receptor.js";

const ALIAS = "a7f3@gastos.test";

/** Cliente mínimo: manda bytes y lee respuestas completas. */
class Cliente {
  private recibido = "";
  private esperando: (() => void) | undefined;
  cerrado = false;
  private constructor(readonly socket: Socket) {
    socket.on("data", (d) => ((this.recibido += d.toString("latin1")), this.esperando?.()));
    socket.on("close", () => ((this.cerrado = true), this.esperando?.()));
    socket.on("error", () => {});
  }
  static async abrir(puerto: number): Promise<Cliente> {
    const socket = connect(puerto, "127.0.0.1");
    const cliente = new Cliente(socket);
    await new Promise((listo) => socket.once("connect", listo));
    return cliente;
  }
  /** La próxima respuesta (su última línea trae espacio tras el código), o "" si se cerró. */
  async respuesta(): Promise<string> {
    for (;;) {
      const fin = /(^|\n)\d{3} [^\n]*\r\n/.exec(this.recibido);
      if (fin) {
        const hasta = fin.index + fin[0].length;
        const texto = this.recibido.slice(0, hasta);
        this.recibido = this.recibido.slice(hasta);
        return texto.trim();
      }
      if (this.cerrado) return "";
      await new Promise<void>((listo) => (this.esperando = listo));
    }
  }
  async decir(texto: string): Promise<string> {
    this.socket.write(texto);
    return this.respuesta();
  }
  async hastaDatos(para = ALIAS): Promise<void> {
    await this.respuesta();
    await this.decir("EHLO x\r\n");
    await this.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    await this.decir(`RCPT TO:<${para}>\r\n`);
    await this.decir("DATA\r\n");
  }
}

describe("receptor SMTP", () => {
  let carpeta: string;
  let cola: ColaDeCorreos;
  let puerto: number;
  let cerrar: (() => Promise<void>) | undefined;
  const clientes: Cliente[] = [];
  const registro: string[] = [];

  async function levantar(cambios: Partial<OpcionesDelReceptor> = {}): Promise<void> {
    const receptor = crearReceptor({
      cola,
      alias: new Alias(join(carpeta, "alias")),
      nombre: "gastos.test",
      maxBytes: 2000,
      maxConexiones: 5,
      maxConexionesPorIp: 5,
      maxMensajesALaVez: 4,
      maxMensajesPorIp: 4,
      plazoDeDatosMs: 10_000,
      duracionMaximaMs: 10_000,
      silencioMaximoMs: 10_000,
      registrar: (m) => registro.push(m),
      ...cambios,
    });
    await new Promise<void>((listo) => receptor.listen(0, "127.0.0.1", listo));
    const direccion = receptor.server.address();
    if (direccion === null || typeof direccion === "string") throw new Error("sin puerto");
    puerto = direccion.port;
    cerrar = () => new Promise<void>((listo) => receptor.close(() => listo()));
  }
  async function cliente(): Promise<Cliente> {
    const c = await Cliente.abrir(puerto);
    clientes.push(c);
    return c;
  }
  const enCola = async () => Promise.all((await cola.listar()).map((id) => cola.leer(id)));

  beforeEach(async () => {
    carpeta = await mkdtemp(join(tmpdir(), "receptor-"));
    await writeFile(join(carpeta, "alias"), `# comentario\n${ALIAS}\notro@gastos.test\n`);
    cola = new ColaDeCorreos(join(carpeta, "cola"), { maxCorreos: 3, maxBytes: 100_000, maxBytesPorCorreo: 2000 });
    await cola.preparar();
    registro.length = 0;
  });
  afterEach(async () => {
    for (const c of clientes.splice(0)) c.socket.destroy();
    await cerrar?.();
    cerrar = undefined;
    await rm(carpeta, { recursive: true, force: true });
  });

  it("guarda el mensaje tal como llegó, con el punto inicial restituido", async () => {
    await levantar();
    const c = await cliente();
    await c.hastaDatos(ALIAS.toUpperCase());
    expect(await c.decir("Subject: hola\r\n\r\n..punto\r\nfin\r\n.\r\n")).toMatch(/^250/);
    const [correo] = await enCola();
    expect(correo?.contenido.toString()).toBe("Subject: hola\r\n\r\n.punto\r\nfin\r\n");
    expect(correo?.sobre).toMatchObject({ de: "yo@ejemplo.test", para: ALIAS, ip: "127.0.0.1" });
  });

  it("rechaza en firme una casilla que no existe", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    expect(await c.decir("RCPT TO:<nadie@gastos.test>\r\n")).toMatch(/^550/);
    expect(await c.decir("DATA\r\n")).toMatch(/^503/);
    expect(await enCola()).toEqual([]);
  });

  it.each([
    ["no existe", async () => rm(join(carpeta, "alias"))],
    ["está vacía", async () => writeFile(join(carpeta, "alias"), "# nada\n")],
  ])("si la lista de alias %s pide reintentar, no rechaza en firme", async (_caso, romper) => {
    await levantar();
    await romper();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    expect(await c.decir(`RCPT TO:<${ALIAS}>\r\n`)).toMatch(/^451/);
  });

  it("toma los cambios de la lista sin reiniciar", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    expect(await c.decir("RCPT TO:<nuevo@gastos.test>\r\n")).toMatch(/^550/);
    await writeFile(join(carpeta, "alias"), "nuevo@gastos.test\n");
    expect(await c.decir("RCPT TO:<nuevo@gastos.test>\r\n")).toMatch(/^250/);
  });

  it("acepta un solo destinatario por entrega", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    expect(await c.decir(`RCPT TO:<${ALIAS}>\r\n`)).toMatch(/^250/);
    expect(await c.decir("RCPT TO:<otro@gastos.test>\r\n")).toMatch(/^452/);
  });

  it("rechaza en firme un mensaje más grande que el tope y sigue atendiendo", async () => {
    await levantar();
    const c = await cliente();
    await c.hastaDatos();
    expect(await c.decir(`${"x".repeat(5000)}\r\n.\r\n`)).toMatch(/^552/);
    expect(await enCola()).toEqual([]);
    expect(await c.decir("NOOP\r\n")).toMatch(/^250/);
  });

  it("con la cola llena pide reintentar", async () => {
    await levantar();
    for (let i = 0; i < 3; i++) await cola.guardar({ de: "a", para: "b", ip: "c", recibido: 1 }, Buffer.from("x"));
    const c = await cliente();
    await c.hastaDatos();
    expect(await c.decir("hola\r\n.\r\n")).toMatch(/^452/);
  });

  it("si no puede guardar pide reintentar y no cuenta el motivo", async () => {
    await levantar({ cola: { guardar: () => Promise.reject(new Error("disco roto en /secreto")) } });
    const c = await cliente();
    await c.hastaDatos();
    const r = await c.decir("hola\r\n.\r\n");
    expect(r).toMatch(/^451/);
    expect(r).not.toMatch(/secreto|disco/);
    expect(registro.join()).not.toMatch(/secreto/);
  });

  it.each([
    ["LF suelto antes del punto", "\n.\r\n"],
    ["LF suelto a ambos lados", "\n.\n"],
    ["CR suelto a ambos lados", "\r.\r"],
    ["LF suelto después del punto", "\r\n.\n"],
  ])("no corta el mensaje con un fin falso: %s", async (_caso, falso) => {
    await levantar();
    const c = await cliente();
    await c.hastaDatos();
    c.socket.write(`uno${falso}MAIL FROM:<intruso@x.test>\r\nRCPT TO:<${ALIAS}>\r\nDATA\r\ncolado\r\n.\r\n`);
    await c.respuesta();
    const correos = await enCola();
    expect(correos.length).toBe(1);
    expect(correos[0]?.sobre.de).toBe("yo@ejemplo.test");
    // lo que venía detrás del fin falso quedó adentro del mensaje, no se ejecutó
    expect(correos[0]?.contenido.toString()).toContain("MAIL FROM:<intruso@x.test>");
  });

  it("no autentica ni ofrece STARTTLS sin certificado", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    const ehlo = await c.decir("EHLO x\r\n");
    expect(ehlo).not.toMatch(/AUTH|STARTTLS/);
    expect(await c.decir("AUTH PLAIN AAA=\r\n")).toMatch(/^5\d\d/);
    expect(await c.decir("STARTTLS\r\n")).toMatch(/^5\d\d/);
  });

  it("corta al que pasa el tope de conexiones por dirección y vuelve a aceptar al liberarse", async () => {
    await levantar({ maxConexionesPorIp: 2 });
    const primero = await cliente();
    expect(await primero.respuesta()).toMatch(/^220/);
    expect(await (await cliente()).respuesta()).toMatch(/^220/);
    expect(await (await cliente()).respuesta()).toMatch(/^421/);
    primero.socket.destroy();
    await new Promise((listo) => setTimeout(listo, 100));
    expect(await (await cliente()).respuesta()).toMatch(/^220/);
  });

  it("corta al que pasa el tope total", async () => {
    await levantar({ maxConexiones: 1 });
    expect(await (await cliente()).respuesta()).toMatch(/^220/);
    expect(await (await cliente()).respuesta()).toMatch(/^421/);
  });

  it("al cerrarse una conexión libera su lugar del total", async () => {
    await levantar({ maxConexiones: 1 });
    const primero = await cliente();
    expect(await primero.respuesta()).toMatch(/^220/);
    primero.socket.destroy();
    await new Promise((listo) => setTimeout(listo, 100));
    expect(await (await cliente()).respuesta()).toMatch(/^220/);
  });

  it("corta una conexión que dura demasiado aunque siga mandando", async () => {
    await levantar({ duracionMaximaMs: 500 });
    const c = await cliente();
    await c.respuesta();
    const goteo = setInterval(() => c.socket.write("N"), 100);
    const inicio = Date.now();
    await new Promise((listo) => c.socket.once("close", listo));
    clearInterval(goteo);
    expect(Date.now() - inicio).toBeLessThan(2000);
  });

  it("corta al que se queda callado", async () => {
    await levantar({ silencioMaximoMs: 300 });
    const c = await cliente();
    await c.respuesta();
    expect(await c.respuesta()).toMatch(/^421/);
  });

  it("las conexiones que pasaron a TLS liberan su lugar", async () => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=gastos.test", "-keyout", join(carpeta, "k"), "-out", join(carpeta, "c")], { stdio: "ignore" });
    await levantar({ maxConexionesPorIp: 2, tls: { key: await readFile(join(carpeta, "k")), cert: await readFile(join(carpeta, "c")) } });
    for (let i = 0; i < 5; i++) {
      const c = await cliente();
      expect(await c.respuesta()).toMatch(/^220/);
      await c.decir("EHLO x\r\n");
      expect(await c.decir("STARTTLS\r\n")).toMatch(/^220/);
      const seguro = cifrar({ socket: c.socket, rejectUnauthorized: false });
      await new Promise((listo) => seguro.once("secureConnect", listo));
      seguro.on("error", () => {});
      seguro.end("QUIT\r\n");
      await new Promise((listo) => setTimeout(listo, 100));
      seguro.destroy();
      c.socket.destroy();
      await new Promise((listo) => setTimeout(listo, 50));
    }
  });

  it("con demasiados mensajes a la vez pide reintentar, y libera el lugar aunque se corten", async () => {
    await levantar({ maxMensajesALaVez: 1 });
    const primero = await cliente();
    await primero.hastaDatos();
    primero.socket.write("a medias");
    const segundo = await cliente();
    await segundo.hastaDatos();
    expect(await segundo.decir("hola\r\n.\r\n")).toMatch(/^451/);
    primero.socket.destroy();
    await new Promise((listo) => setTimeout(listo, 200));
    const tercero = await cliente();
    await tercero.hastaDatos();
    expect(await tercero.decir("hola\r\n.\r\n")).toMatch(/^250/);
    expect(registro.join()).toContain("entrega interrumpida");
  });

  it("no anuncia avisos de entrega", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    expect(await c.decir("EHLO x\r\n")).not.toMatch(/DSN/);
  });

  it("limitación conocida: «postmaster» a secas se rechaza si no está en la lista", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    expect(await c.decir("RCPT TO:<postmaster>\r\n")).toMatch(/^550/);
  });

  async function certificado(): Promise<{ key: Buffer; cert: Buffer }> {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=gastos.test", "-keyout", join(carpeta, "k"), "-out", join(carpeta, "c")], { stdio: "ignore" });
    return { key: await readFile(join(carpeta, "k")), cert: await readFile(join(carpeta, "c")) };
  }

  it("pasar a TLS y cortar muchas veces no deja temporizadores ni conexiones retenidas", async () => {
    await levantar({ duracionMaximaMs: 60_000, maxConexionesPorIp: 3, tls: await certificado() });
    const temporizadores = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const antes = temporizadores();
    for (let i = 0; i < 40; i++) {
      const c = await cliente();
      expect(await c.respuesta()).toMatch(/^220/);
      await c.decir("EHLO x\r\n");
      await c.decir("STARTTLS\r\n");
      c.socket.destroy();
      await new Promise((listo) => setTimeout(listo, 10));
    }
    await new Promise((listo) => setTimeout(listo, 200));
    expect(temporizadores()).toBeLessThan(antes + 10);
  }, 30_000);

  it("exige TLS 1.2 como mínimo aunque Node permita menos", async () => {
    const original = tls.DEFAULT_MIN_VERSION;
    tls.DEFAULT_MIN_VERSION = "TLSv1";
    try {
      await levantar({ tls: await certificado() });
      const c = await cliente();
      await c.respuesta();
      await c.decir("EHLO x\r\n");
      await c.decir("STARTTLS\r\n");
      const viejo = cifrar({ socket: c.socket, rejectUnauthorized: false, minVersion: "TLSv1.1", maxVersion: "TLSv1.1", ciphers: "DEFAULT:@SECLEVEL=0" });
      const resultado = await new Promise<string>((listo) => {
        viejo.once("secureConnect", () => listo("aceptado"));
        viejo.once("error", () => listo("rechazado"));
      });
      expect(resultado).toBe("rechazado");
      viejo.destroy();
    } finally {
      tls.DEFAULT_MIN_VERSION = original;
    }
  });

  it("una sola dirección no puede ocupar todos los lugares de mensaje", async () => {
    await levantar({ maxMensajesALaVez: 2, maxMensajesPorIp: 1 });
    const lento = await cliente();
    await lento.hastaDatos();
    lento.socket.write("a medias");
    const otro = await cliente();
    await otro.hastaDatos();
    expect(await otro.decir("hola\r\n.\r\n")).toMatch(/^451/);
    lento.socket.destroy();
  });

  it("corta un mensaje que tarda demasiado en llegar, aunque siga mandando", async () => {
    await levantar({ plazoDeDatosMs: 500 });
    const c = await cliente();
    await c.hastaDatos();
    const goteo = setInterval(() => c.socket.write("a"), 100);
    const inicio = Date.now();
    await new Promise((listo) => c.socket.once("close", listo));
    clearInterval(goteo);
    expect(Date.now() - inicio).toBeLessThan(2000);
    expect(await enCola()).toEqual([]);
  });

  it("los que no consiguieron lugar no lo ocupan mientras terminan de mandar", async () => {
    await levantar({ maxMensajesALaVez: 1 });
    const primero = await cliente();
    await primero.hastaDatos();
    primero.socket.write("uno\r\n");
    const sinLugar = await cliente();
    await sinLugar.hastaDatos();
    sinLugar.socket.write("lento");
    expect(await primero.decir(".\r\n")).toMatch(/^250/);
    const tercero = await cliente();
    await tercero.hastaDatos();
    expect(await tercero.decir("tres\r\n.\r\n")).toMatch(/^250/);
    sinLugar.socket.destroy();
  });

  it("corta la conexión que prueba casillas una tras otra", async () => {
    await levantar();
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("MAIL FROM:<yo@ejemplo.test>\r\n");
    for (let i = 0; i < 5; i++) expect(await c.decir(`RCPT TO:<n${i}@gastos.test>\r\n`)).toMatch(/^550/);
    expect(await c.decir("RCPT TO:<otro-mas@gastos.test>\r\n")).toMatch(/^421/);
    expect(await c.decir(`RCPT TO:<${ALIAS}>\r\n`)).toBe("");
  });

  it("registra el código de un fallo de conexión", async () => {
    await levantar({ tls: await certificado() });
    const c = await cliente();
    await c.respuesta();
    await c.decir("EHLO x\r\n");
    await c.decir("STARTTLS\r\n");
    c.socket.write("esto no es un saludo TLS\r\n");
    await new Promise((listo) => setTimeout(listo, 300));
    expect(registro.join("\n")).toMatch(/conexión: [A-Z_]{3,}/);
  });

  it("acepta desde una dirección permitida y pregunta por la del cliente", async () => {
    const vistas: string[] = [];
    await levantar({ origen: { permite: async (ip) => (vistas.push(ip), true) } });
    const c = await cliente();
    expect(await c.respuesta()).toMatch(/^220/);
    expect(vistas).toEqual(["127.0.0.1"]);
  });

  it.each([
    ["no es de Google", async () => false, /origen no reconocido: 127/],
    ["no se puede saber", async () => Promise.reject(new Error("DNS")), /origen sin comprobar/],
  ])("si la dirección %s la despide al conectar, pidiendo reintentar", async (_caso, permite, registrado) => {
    await levantar({ origen: { permite } });
    const c = await cliente();
    expect(await c.respuesta()).toMatch(/^421/);
    await new Promise((listo) => setTimeout(listo, 100));
    expect(c.cerrado).toBe(true);
    expect(await enCola()).toEqual([]);
    expect(registro.join()).toMatch(registrado);
  });

  it("muchas conexiones rechazadas no llenan el log", async () => {
    await levantar({ origen: { permite: async () => false }, maxConexionesPorIp: 50, maxConexiones: 50 });
    for (let i = 0; i < 40; i++) expect(await (await cliente()).respuesta()).toMatch(/^421/);
    expect(registro.filter((l) => l.startsWith("origen"))).toHaveLength(10);
  });

  it.each([
    ["ya se saben ajenos", (ip: string) => ip === "127.0.0.1"],
    ["se averiguan al conectar", undefined],
  ])("quienes %s y no cierran su lado no ocupan lugares", async (_caso, conocido) => {
    await levantar({ maxConexiones: 3, maxConexionesPorIp: 3, origen: { permite: async (ip) => ip === "127.0.0.1", ...(conocido && { conocido }) } });
    const ajenos = [];
    for (let i = 0; i < 12; i++) {
      // allowHalfOpen: recibe la despedida y no cierra
      const socket = connect({ port: puerto, host: "127.0.0.1", localAddress: `127.0.0.${2 + (i % 4)}`, allowHalfOpen: true });
      socket.on("error", () => {});
      socket.resume();
      await new Promise((listo) => socket.once("connect", listo));
      ajenos.push(socket);
    }
    await new Promise((listo) => setTimeout(listo, 400));
    for (let i = 0; i < 3; i++) expect(await (await cliente()).respuesta()).toMatch(/^220/);
    for (const socket of ajenos) socket.destroy();
  });
});
