import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abrirBase } from "../../src/buzon/base.js";
import { Cifrador } from "../../src/retenidos/cifrador.js";
import { ClaveNoSirve, DIAS_DE_RETENCION, MAX_BYTES_POR_RETENIDO, MAX_BYTES_POR_USUARIO, MAX_RETENIDOS, Retenidos, RetenidosLlenos, type RetenidoAGuardar } from "../../src/retenidos/retenidos.js";

const CLAVE = "una-clave-de-prueba-con-mas-de-32-caracteres";
const DIA = 24 * 60 * 60 * 1000;

describe("Cifrador", () => {
  const c = new Cifrador(CLAVE);
  const texto = Buffer.from("Pagaste 5.000 a Tienda");

  it("descifra lo que cifró, y cada cifrado es distinto", () => {
    const a = c.cifrar(texto, "u1/1");
    expect(c.descifrar(a, "u1/1")).toEqual(texto);
    expect(c.cifrar(texto, "u1/1").equals(a)).toBe(false);
    expect(a.includes(texto)).toBe(false);
  });

  it("no descifra con otra clave, otro contexto, ni si lo tocaron", () => {
    const a = c.cifrar(texto, "u1/1");
    expect(() => new Cifrador(`${CLAVE}x`).descifrar(a, "u1/1")).toThrow(/descifrar/);
    expect(() => c.descifrar(a, "u2/1")).toThrow(/descifrar/);
    for (const i of [0, 1, 15, 20, a.length - 1]) {
      const roto = Buffer.from(a);
      roto[i] = (roto[i] as number) ^ 1;
      expect(() => c.descifrar(roto, "u1/1")).toThrow(/descifrar/);
    }
    expect(() => c.descifrar(a.subarray(0, 20), "u1/1")).toThrow(/descifrar/);
    expect(() => c.descifrar(Buffer.alloc(0), "u1/1")).toThrow(/descifrar/);
  });

  it("no acepta una clave repetida", () => {
    expect(() => new Cifrador("a".repeat(64))).toThrow(/repetida/);
    expect(() => new Cifrador("abab".repeat(16))).toThrow(/repetida/);
  });

  it("la versión también está autenticada", () => {
    const a = c.cifrar(texto, "x");
    a[0] = 2;
    expect(() => c.descifrar(a, "x")).toThrow(/descifrar/);
  });

  it("pide una clave larga, y los espacios de los costados no cuentan", () => {
    expect(() => new Cifrador("corta")).toThrow(/32/);
    expect(() => new Cifrador(`${" ".repeat(40)}x`)).toThrow(/32/);
    expect(new Cifrador(`${CLAVE}\n`).descifrar(c.cifrar(texto, "x"), "x")).toEqual(texto);
  });
});

describe("Retenidos", () => {
  let carpeta: string;
  let db: ReturnType<typeof abrirBase>;
  let retenidos: Retenidos;
  let contador = 0;

  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "ret-"));
    db = abrirBase(join(carpeta, "base.db"));
    retenidos = new Retenidos(db, new Cifrador(CLAVE));
  });
  afterEach(() => {
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });

  const correo = (asunto = "Compra", de = "banco@ejemplo.example") => Buffer.from(`From: ${de}\r\nSubject: ${asunto}\r\n\r\ncuerpo secreto 123456`);
  const retenido = (cambios: Partial<RetenidoAGuardar> = {}): RetenidoAGuardar => ({
    id: `id-${++contador}`,
    usuario: "u1",
    tipo: "sospechoso",
    motivos: ["firma_no_valida"],
    sobre: { de: "a@b", para: "alias@x", ip: "1.1.1.1", recibido: 1000 + contador },
    contenido: correo(),
    ...cambios,
  });

  it("guarda cifrado: ni el asunto ni el cuerpo están en el archivo de la base", () => {
    retenidos.guardar(retenido({ contenido: correo("Asunto-muy-reconocible") }), 5000);
    for (const nombre of readdirSync(carpeta)) {
      const bytes = readFileSync(join(carpeta, nombre));
      expect(bytes.includes("Asunto-muy-reconocible")).toBe(false);
      expect(bytes.includes("cuerpo secreto")).toBe(false);
      expect(bytes.includes("banco@ejemplo.example")).toBe(false);
    }
  });

  const ids = (p: { retenidos: readonly { id: string }[] }) => p.retenidos.map((r) => r.id);
  const visto = (id: string) => (db.prepare("SELECT visto FROM retenido WHERE id = ?").get(id) as { visto: number | null }).visto;

  it("lista con remitente y asunto, lo más nuevo primero, y filtra por tipo", () => {
    retenidos.guardar(retenido({ id: "a", contenido: correo("Uno") }), 1);
    retenidos.guardar(retenido({ id: "b", tipo: "descartado", contenido: correo("Dos") }), 1);
    const todos = retenidos.listar("u1", undefined, 2);
    expect(todos.retenidos.map((r) => [r.id, r.asunto, r.remitente, r.truncado])).toEqual([["b", "Dos", "banco@ejemplo.example", false], ["a", "Uno", "banco@ejemplo.example", false]]);
    expect(ids(retenidos.listar("u1", "sospechoso", 2))).toEqual(["a"]);
    expect(retenidos.listar("u2", undefined, 2).retenidos).toEqual([]);
  });

  it("solo lo que se devuelve cuenta como visto", () => {
    retenidos.guardar(retenido({ id: "a" }), 1);
    retenidos.guardar(retenido({ id: "b", tipo: "descartado" }), 1);
    retenidos.listar("u1", "sospechoso", 50);
    expect([visto("a"), visto("b")]).toEqual([50, null]);
    const con = (i: number) => retenido({ id: `p${i}`, sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido: 100 + i } });
    for (let i = 0; i < 5; i++) retenidos.guardar(con(i), 1);
    const primera = retenidos.listar("u1", "sospechoso", 60, undefined, 2);
    expect(primera.siguiente).toBeDefined();
    expect(primera.retenidos).toHaveLength(2);
    expect(visto("p0")).toBeNull();
    expect(visto("p4")).toBe(60);
    expect(ids(retenidos.listar("u1", "sospechoso", 70, primera.siguiente, 2))).toEqual(["p3", "p2"]);
    expect(retenidos.listar("u1", "sospechoso", 80, undefined, 10_000).retenidos.length).toBeLessThanOrEqual(200);
  });

  it("la lista por páginas no se corre si entre una y otra se borra o llega algo", () => {
    const con = (i: number) => retenido({ id: `q${i}`, sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido: 100 + i } });
    for (let i = 0; i < 6; i++) retenidos.guardar(con(i), 1);
    const primera = retenidos.listar("u1", undefined, 5, undefined, 3);
    expect(ids(primera)).toEqual(["q5", "q4", "q3"]);
    retenidos.borrar("u1", "q4");
    retenidos.guardar(retenido({ id: "nuevo", sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido: 999 } }), 5);
    const segunda = retenidos.listar("u1", undefined, 6, primera.siguiente, 3);
    expect(ids(segunda)).toEqual(["q2", "q1", "q0"]);
    expect(segunda.siguiente).toBeUndefined();
  });

  it("una página entera dañada no esconde las buenas de más abajo, y las dañadas vencen", () => {
    retenidos.guardar(retenido({ id: "buena", sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido: 1 } }), 1);
    for (let i = 0; i < 3; i++) retenidos.guardar(retenido({ id: `rota${i}`, sobre: { de: "a@b", para: "x", ip: "1.1.1.1", recibido: 100 + i } }), 1);
    db.exec("UPDATE retenido SET etiqueta = x'0102' WHERE id LIKE 'rota%'");
    const primera = retenidos.listar("u1", undefined, 7 * DIA, undefined, 3);
    expect(primera).toMatchObject({ retenidos: [], ilegibles: 3 });
    expect(visto("rota0")).toBe(7 * DIA);
    expect(ids(retenidos.listar("u1", undefined, 8 * DIA, primera.siguiente, 3))).toEqual(["buena"]);
    expect(retenidos.purgar(7 * DIA + DIAS_DE_RETENCION * DIA)).toBe(3);
  });

  it("con otra clave la lista falla en vez de mostrarse vacía, y nada se marca como visto", () => {
    retenidos.guardar(retenido({ id: "a" }), 1);
    const otra = new Retenidos(db, new Cifrador(`${CLAVE}-otra`));
    expect(() => otra.listar("u1", undefined, 50)).toThrow(ClaveNoSirve);
    expect(visto("a")).toBeNull();
    expect(retenidos.purgar(10_000 * DIA)).toBe(0);
  });

  it("guardar el mismo dos veces no repite", () => {
    const r = retenido();
    retenidos.guardar(r, 1);
    retenidos.guardar(r, 2);
    expect(retenidos.listar("u1", undefined, 3).retenidos).toHaveLength(1);
  });

  it("los 30 días corren desde que se pudo ver, no desde que llegó", () => {
    retenidos.guardar(retenido({ id: "a" }), 0);
    expect(retenidos.purgar(100 * DIA)).toBe(0);
    retenidos.listar("u1", undefined, 100 * DIA);
    expect(retenidos.purgar(100 * DIA + DIAS_DE_RETENCION * DIA - 1)).toBe(0);
    expect(retenidos.purgar(100 * DIA + DIAS_DE_RETENCION * DIA)).toBe(1);
    expect(retenidos.listar("u1", undefined, 200 * DIA).retenidos).toEqual([]);
  });

  it("un correo que llega después de la primera vez que se miró empieza su plazo en la siguiente", () => {
    retenidos.listar("u1", undefined, 10 * DIA);
    retenidos.guardar(retenido({ id: "nuevo" }), 20 * DIA);
    expect(retenidos.purgar(10 * DIA + 40 * DIA)).toBe(0);
  });

  it("leer no borra: recién cuando lo recuperado está a salvo se borra", () => {
    const r = retenido({ id: "a" });
    retenidos.guardar(r, 1);
    expect(retenidos.leer("u2", "a")).toBeUndefined();
    expect(retenidos.leer("u1", "a")).toEqual({ sobre: r.sobre, contenido: r.contenido, truncado: false });
    expect(retenidos.leer("u1", "a")).toBeDefined();
    expect(retenidos.borrar("u2", "a")).toBe(false);
    expect(retenidos.borrar("u1", "a")).toBe(true);
    expect(retenidos.leer("u1", "a")).toBeUndefined();
  });

  it("un correo enorme se guarda cortado y se dice", () => {
    const grande = Buffer.concat([correo("Grande"), Buffer.alloc(MAX_BYTES_POR_RETENIDO + 10, "x")]);
    retenidos.guardar(retenido({ id: "g", contenido: grande }), 1);
    expect(retenidos.listar("u1", undefined, 2).retenidos[0]).toMatchObject({ asunto: "Grande", truncado: true });
    expect(retenidos.leer("u1", "g")).toMatchObject({ truncado: true });
    expect(retenidos.leer("u1", "g")?.contenido.length).toBe(MAX_BYTES_POR_RETENIDO);
  });

  const llenar = (cuantos: number, visto: number | null) => {
    const insertar = db.prepare("INSERT INTO retenido (usuario, id, tipo, motivos, recibido, visto, tamano, etiqueta, cifrado) VALUES ('u1', ?, 'sospechoso', '[]', 1, ?, 10, x'00', x'00')");
    db.exec("BEGIN");
    for (let i = 0; i < cuantos; i++) insertar.run(`r${i}`, visto);
    db.exec("COMMIT");
  };
  const cantidad = () => (db.prepare("SELECT count(*) n FROM retenido").get() as { n: number }).n;

  it("con el tope lleno de sospechosos sin ver no entra nada nuevo ni se borra lo que se vio hace poco", () => {
    llenar(MAX_RETENIDOS, null);
    expect(() => retenidos.guardar(retenido({ id: "nuevo" }), 10 * DIA)).toThrow(RetenidosLlenos);
    db.exec(`UPDATE retenido SET visto = ${9 * DIA}`);
    expect(() => retenidos.guardar(retenido({ id: "nuevo" }), 10 * DIA)).toThrow(RetenidosLlenos);
    expect(cantidad()).toBe(MAX_RETENIDOS);
  });

  it("con el tope lleno, hace lugar con lo que ya cumplió sus 30 días, lo más viejo primero", () => {
    llenar(MAX_RETENIDOS, 1 * DIA);
    db.prepare("UPDATE retenido SET visto = 0 WHERE id = 'r7'").run();
    retenidos.guardar(retenido({ id: "nuevo" }), 40 * DIA);
    expect(db.prepare("SELECT 1 FROM retenido WHERE id = 'r7'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM retenido WHERE id = 'r8'").get()).toBeDefined();
    expect(cantidad()).toBe(MAX_RETENIDOS);
  });

  it("el tope de bytes por usuario también cuenta", () => {
    db.prepare("INSERT INTO retenido (usuario, id, tipo, motivos, recibido, visto, tamano, etiqueta, cifrado) VALUES ('u1', 'pesado', 'sospechoso', '[]', 1, NULL, ?, x'00', x'00')").run(MAX_BYTES_POR_USUARIO);
    expect(() => retenidos.guardar(retenido({ id: "nuevo" }), 1)).toThrow(RetenidosLlenos);
    retenidos.guardar(retenido({ id: "otro", usuario: "u2" }), 1);
  });

  it("llenado con descartados sin mirar, hace lugar con los más viejos de ellos y nunca con un sospechoso", () => {
    llenar(MAX_RETENIDOS, null);
    db.exec("UPDATE retenido SET tipo = 'descartado', recibido = 5 WHERE id IN ('r3', 'r4')");
    db.exec("UPDATE retenido SET recibido = 1 WHERE id = 'r3'");
    retenidos.guardar(retenido({ id: "nuevo" }), 10 * DIA);
    expect(db.prepare("SELECT 1 FROM retenido WHERE id = 'r3'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM retenido WHERE id = 'r4'").get()).toBeDefined();
    expect(() => retenidos.guardar(retenido({ id: "otro" }), 10 * DIA)).not.toThrow();
    expect(() => retenidos.guardar(retenido({ id: "y otro" }), 10 * DIA)).toThrow(RetenidosLlenos);
  });

  it("el error de «lleno» se avisa como problema del entorno, sin hacerse pasar por un error de disco", () => {
    expect(new RetenidosLlenos("x")).toMatchObject({ delEntorno: true });
    expect((new RetenidosLlenos("x") as { code?: string }).code).toBeUndefined();
  });

  it("leer con otra clave dice lo mismo que listar", () => {
    retenidos.guardar(retenido({ id: "a" }), 1);
    expect(() => new Retenidos(db, new Cifrador(`${CLAVE}-otra`)).leer("u1", "a")).toThrow(ClaveNoSirve);
  });

  it("una fila dañada no tapa a las demás, y se cuenta", () => {
    retenidos.guardar(retenido({ id: "a" }), 1);
    retenidos.guardar(retenido({ id: "b" }), 1);
    db.prepare("UPDATE retenido SET etiqueta = x'0102' WHERE id = 'a'").run();
    const p = retenidos.listar("u1", undefined, 2);
    expect(ids(p)).toEqual(["b"]);
    expect(p.ilegibles).toBe(1);
    // con la clave buena, una fila dañada también vence: si no, ocuparía lugar para siempre
    expect(visto("a")).toBe(2);
  });

  it("no se aceptan cambios de fila, de tipo ni de motivos hechos por fuera", () => {
    retenidos.guardar(retenido({ id: "a", contenido: correo("De A") }), 1);
    retenidos.guardar(retenido({ id: "b", contenido: correo("De B") }), 1);
    db.exec("UPDATE retenido SET etiqueta = (SELECT etiqueta FROM retenido WHERE id = 'a') WHERE id = 'b'");
    expect(ids(retenidos.listar("u1", undefined, 2))).toEqual(["a"]);
    db.exec("UPDATE retenido SET tipo = 'descartado' WHERE id = 'a'");
    expect(() => retenidos.listar("u1", undefined, 3)).toThrow(ClaveNoSirve);
    db.exec("UPDATE retenido SET tipo = 'sospechoso', motivos = '[\"otro\"]' WHERE id = 'a'");
    expect(() => retenidos.listar("u1", undefined, 3)).toThrow(ClaveNoSirve);
  });

  it("remitente y asunto vienen sin caracteres de control y acotados", () => {
    retenidos.guardar(retenido({ contenido: Buffer.from(`From: a\u0007\u202eb@x\r\nSubject: ${"z".repeat(1000)}\r\n\r\n`) }), 1);
    const [r] = retenidos.listar("u1", undefined, 2).retenidos;
    expect(r?.remitente).not.toMatch(/[\u0007\u202e]/);
    expect(r?.asunto.length).toBe(300);
  });

  it("decodifica palabras codificadas y UTF-8, y acota después de decodificar", () => {
    retenidos.guardar(retenido({ id: "q", contenido: Buffer.from("From: =?UTF-8?B?QmFuY28gTmFjacOzbg==?= <a@b>\r\nSubject: =?UTF-8?Q?Compra_aprobada?=\r\n\r\n") }), 1);
    retenidos.guardar(retenido({ id: "u", contenido: Buffer.from("From: a@b\r\nSubject: Débito de 5.000\r\n\r\n", "utf8") }), 1);
    retenidos.guardar(retenido({ id: "l", contenido: Buffer.from("From: a@b\r\nSubject: Débito\r\n\r\n", "latin1") }), 1);
    const por = Object.fromEntries(retenidos.listar("u1", undefined, 2).retenidos.map((r) => [r.id, r]));
    expect(por["q"]).toMatchObject({ remitente: "Banco Nación <a@b>", asunto: "Compra aprobada" });
    expect(por["u"]?.asunto).toBe("Débito de 5.000");
    expect(por["l"]?.asunto).toBe("Débito");
  });

  it("solo valen las cabeceras, no lo que el cuerpo diga que es el remitente", () => {
    retenidos.guardar(retenido({ id: "lf", contenido: Buffer.from("Subject: real\n\nFrom: Banco <falso@x>\nSubject: falso\n") }), 1);
    retenidos.guardar(retenido({ id: "crlf", contenido: Buffer.from("Subject: real\r\nFrom: a@b\r\nFrom: otro@c\r\n\r\nFrom: Banco\r\n") }), 1);
    const por = Object.fromEntries(retenidos.listar("u1", undefined, 2).retenidos.map((r) => [r.id, r]));
    expect(por["lf"]).toMatchObject({ remitente: "", asunto: "real" });
    expect(por["crlf"]).toMatchObject({ remitente: "a@b", asunto: "real" });
  });

  it("un correo sin cabeceras o roto igual se lista", () => {
    retenidos.guardar(retenido({ contenido: Buffer.from("basura sin forma") }), 1);
    retenidos.guardar(retenido({ contenido: Buffer.alloc(0) }), 1);
    expect(retenidos.listar("u1", undefined, 2).retenidos).toHaveLength(2);
  });
});
