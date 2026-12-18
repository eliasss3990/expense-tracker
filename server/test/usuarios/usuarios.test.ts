import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abrirBase } from "../../src/buzon/base.js";
import { Alias } from "../../src/receptor/alias.js";
import { escribirListaDeAlias, ListaDeAliasVacia } from "../../src/usuarios/archivoDeAlias.js";
import { DatoInvalido, NoExiste, nuevoAlias, Usuarios, YaExiste, type AltaDeUsuario } from "../../src/usuarios/usuarios.js";

const ALTA: AltaDeUsuario = { correo: "Elias@Ejemplo.example", nombre: "Elías", terminaciones: ["1234", "5678"], cuentasPropias: [{ entidad: "Banco", terminacion: "9999" }], zonaHoraria: "America/Asuncion" };

describe("Usuarios", () => {
  let carpeta: string;
  let db: ReturnType<typeof abrirBase>;
  let usuarios: Usuarios;

  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "usr-"));
    db = abrirBase(join(carpeta, "base.db"));
    usuarios = new Usuarios(db, new Set(["familiar", "google-play"]), () => 5);
  });
  afterEach(() => {
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });

  it("da de alta con un alias al azar y un token que se muestra una sola vez", () => {
    const { usuario, token } = usuarios.alta(ALTA);
    expect(usuario).toMatchObject({ correo: "elias@ejemplo.example", nombre: "Elías", terminaciones: ["1234", "5678"], zonaHoraria: "America/Asuncion" });
    expect(usuario.alias).toMatch(/^[a-z2-7]{26}$/);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(usuarios.autenticar(token)).toEqual(usuario);
    // en la base solo queda la huella
    const crudo = JSON.stringify(db.prepare("SELECT * FROM usuario").all());
    expect(crudo).not.toContain(token);
  });

  it("los alias y los tokens no se repiten ni se parecen", () => {
    const alias = new Set(Array.from({ length: 2000 }, nuevoAlias));
    expect(alias.size).toBe(2000);
    const a = usuarios.alta(ALTA);
    const b = usuarios.alta({ ...ALTA, correo: "otro@ejemplo.example" });
    expect(a.usuario.alias).not.toBe(b.usuario.alias);
    expect(a.token).not.toBe(b.token);
  });

  it("un correo no se da de alta dos veces, aunque cambien las mayúsculas", () => {
    usuarios.alta(ALTA);
    expect(() => usuarios.alta({ ...ALTA, correo: "ELIAS@ejemplo.example" })).toThrow(YaExiste);
  });

  it.each([
    ["correo sin arroba", { correo: "elias" }],
    ["correo con espacios", { correo: "a b@c.d" }],
    ["correo con salto de línea", { correo: "a@b.example\nbcc: x@y.z" }],
    ["nombre vacío", { nombre: "  " }],
    ["nombre con control", { nombre: "A\u0007" }],
    ["terminación con letras", { terminaciones: ["12a4"] }],
    ["terminación larga", { terminaciones: ["123456789"] }],
    ["demasiadas terminaciones", { terminaciones: Array.from({ length: 51 }, () => "1") }],
    ["cuenta propia sin terminación", { cuentasPropias: [{ entidad: "Banco", terminacion: "" }] }],
    ["entidad con control", { cuentasPropias: [{ entidad: "B\u0000", terminacion: "1" }] }],
    ["entidad en blanco", { cuentasPropias: [{ entidad: "   ", terminacion: "1" }] }],
    ["zona inexistente", { zonaHoraria: "Marte/Fobos" }],
  ])("%s: se rechaza", (_caso, cambio) => {
    expect(() => usuarios.alta({ ...ALTA, ...cambio })).toThrow(DatoInvalido);
    expect(usuarios.listar()).toEqual([]);
  });

  it("no autentica con tokens que no son de nadie ni con basura", () => {
    const { token } = usuarios.alta(ALTA);
    for (const malo of ["", "x", `${token}x`, token.slice(1), token.toUpperCase(), "a".repeat(500), "' OR 1=1 --"]) expect(usuarios.autenticar(malo)).toBeUndefined();
  });

  it("rotar el token invalida el anterior en el acto", () => {
    const { usuario, token } = usuarios.alta(ALTA);
    const nuevo = usuarios.rotarToken(usuario.id);
    expect(usuarios.autenticar(token)).toBeUndefined();
    expect(usuarios.autenticar(nuevo)).toEqual(usuario);
    expect(() => usuarios.rotarToken("no-existe")).toThrow(NoExiste);
  });

  it("encuentra al dueño de una casilla y arma las direcciones", () => {
    const { usuario } = usuarios.alta(ALTA);
    const otro = usuarios.alta({ ...ALTA, correo: "otro@ejemplo.example" }).usuario;
    expect(usuarios.porAlias(usuario.alias.toUpperCase())).toEqual(usuario);
    expect(usuarios.porAlias("inexistente")).toBeUndefined();
    expect(usuarios.direcciones("Mail.Ejemplo.example")).toEqual([usuario.alias, otro.alias].sort().map((a) => `${a}@mail.ejemplo.example`));
  });

  it("una dirección de casilla se arma solo con un dominio de verdad", () => {
    usuarios.alta(ALTA);
    for (const mal of ["", "@x.example", "x.example.", "x", "x y.example"]) expect(() => usuarios.direcciones(mal)).toThrow(DatoInvalido);
  });

  it("guarda la zona con su nombre canónico y no acepta desfases fijos", () => {
    expect(usuarios.alta({ ...ALTA, zonaHoraria: "america/asuncion" }).usuario.zonaHoraria).toBe("America/Asuncion");
    for (const zona of ["+03:00", "-0300", "EST5EDT x"]) expect(() => usuarios.alta({ ...ALTA, correo: `${zona.length}@x.example`, zonaHoraria: zona })).toThrow(DatoInvalido);
  });

  it("las cuentas propias se guardan sin espacios de más y sin repetidas", () => {
    const { usuario } = usuarios.alta({ ...ALTA, cuentasPropias: [{ entidad: " Itaú ", terminacion: "1234" }, { entidad: "Itaú", terminacion: "1234" }, { entidad: "Itaú", terminacion: "5678" }] });
    expect(usuario.cuentasPropias).toEqual([{ entidad: "Itaú", terminacion: "1234" }, { entidad: "Itaú", terminacion: "5678" }]);
  });

  it("un choque de alias no se cuenta como correo repetido: se vuelve a probar", () => {
    const a = usuarios.alta(ALTA).usuario;
    let primero = true;
    const choca = new Usuarios(db, new Set(), () => 5, () => {
      if (primero) {
        primero = false;
        return a.alias;
      }
      return nuevoAlias();
    });
    expect(choca.alta({ ...ALTA, correo: "otro@ejemplo.example" }).usuario.alias).not.toBe(a.alias);
    expect(() => choca.alta(ALTA)).toThrow(YaExiste);
  });

  describe("fuentes", () => {
    let id: string;
    beforeEach(() => {
      id = usuarios.alta(ALTA).usuario.id;
    });

    it("nacen en observación, y se buscan por la dirección exacta", () => {
      const f = usuarios.altaDeFuente(id, "Avisos@Familiar.COM.py", "familiar");
      expect(f).toEqual({ direccion: "avisos@familiar.com.py", dominio: "familiar.com.py", plantilla: "familiar", modo: "observacion" });
      expect(usuarios.fuente(id, "AVISOS@familiar.com.py")).toEqual(f);
      for (const parecida of ["avisos@familiar.com.py.evil.example", "avisos@familiar.com", "otro@familiar.com.py", "avisos@xfamiliar.com.py"]) expect(usuarios.fuente(id, parecida)).toBeUndefined();
    });

    it("para registrar solo hace falta una plantilla, también si se intenta saltear el código", () => {
      usuarios.altaDeFuente(id, "a@banco.example", null);
      expect(() => usuarios.cambiarModo(id, "a@banco.example", "automatico")).toThrow(DatoInvalido);
      expect(() => db.prepare("UPDATE fuente SET modo = 'automatico' WHERE direccion = 'a@banco.example'").run()).toThrow(/CHECK/);
      usuarios.ponerPlantilla(id, "a@banco.example", "familiar");
      expect(usuarios.cambiarModo(id, "a@banco.example", "automatico").modo).toBe("automatico");
      expect(usuarios.cambiarModo(id, "a@banco.example", "bloqueada").modo).toBe("bloqueada");
    });

    it("no acepta plantillas que no existen, ni dar de alta dos veces, ni usuarios o fuentes inexistentes", () => {
      expect(() => usuarios.altaDeFuente(id, "a@banco.example", "inventada")).toThrow(DatoInvalido);
      expect(() => usuarios.altaDeFuente(id, "no es una dirección", null)).toThrow(DatoInvalido);
      usuarios.altaDeFuente(id, "a@banco.example", null);
      expect(() => usuarios.altaDeFuente(id, "A@banco.example", null)).toThrow(YaExiste);
      expect(() => usuarios.altaDeFuente("nadie", "b@banco.example", null)).toThrow(NoExiste);
      expect(() => usuarios.cambiarModo(id, "z@banco.example", "bloqueada")).toThrow(NoExiste);
      expect(() => usuarios.ponerPlantilla(id, "z@banco.example", "familiar")).toThrow(NoExiste);
    });

    it("una plantilla que ya no existe en el código no deja pasar a automático", () => {
      usuarios.altaDeFuente(id, "a@banco.example", "familiar");
      const sinFamiliar = new Usuarios(db, new Set(["google-play"]));
      expect(() => sinFamiliar.cambiarModo(id, "a@banco.example", "automatico")).toThrow(DatoInvalido);
      expect(sinFamiliar.cambiarModo(id, "a@banco.example", "bloqueada").modo).toBe("bloqueada");
    });

    it("cada usuario tiene las suyas", () => {
      const otro = usuarios.alta({ ...ALTA, correo: "otro@ejemplo.example" }).usuario.id;
      usuarios.altaDeFuente(id, "a@banco.example", null);
      expect(usuarios.fuente(otro, "a@banco.example")).toBeUndefined();
      expect(usuarios.fuentes(otro)).toEqual([]);
      usuarios.altaDeFuente(otro, "a@banco.example", null);
    });
  });
});

describe("escribirListaDeAlias", () => {
  let carpeta: string;
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "lista-"));
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));

  it("la lee el receptor tal cual, con salto al final y sin dejar temporales", async () => {
    const ruta = join(carpeta, "alias.txt");
    escribirListaDeAlias(ruta, ["a@x.example", "b@x.example"]);
    expect(readFileSync(ruta, "utf8")).toBe("a@x.example\nb@x.example\n");
    expect(statSync(ruta).mode & 0o022).toBe(0);
    const alias = new Alias(ruta);
    expect(await alias.existe("B@x.example")).toBe(true);
    expect(await alias.existe("c@x.example")).toBe(false);
    escribirListaDeAlias(ruta, ["c@x.example"]);
    expect(await alias.existe("c@x.example")).toBe(true);
    expect(await alias.existe("a@x.example")).toBe(false);
  });

  it("dos escrituras a la vez no se pisan: nunca queda un temporal ni una lista a medias", () => {
    const ruta = join(carpeta, "alias.txt");
    for (let i = 0; i < 50; i++) escribirListaDeAlias(ruta, [`a${i}@x.example`, `b${i}@x.example`]);
    expect(readFileSync(ruta, "utf8")).toBe("a49@x.example\nb49@x.example\n");
    expect(readdirSync(carpeta)).toEqual(["alias.txt"]);
  });

  it("no sigue un enlace puesto en el lugar del temporal", () => {
    const ruta = join(carpeta, "alias.txt");
    const victima = join(carpeta, "victima.txt");
    writeFileSync(victima, "no tocar");
    symlinkSync(victima, `${ruta}.tmp`);
    escribirListaDeAlias(ruta, ["a@x.example"]);
    expect(readFileSync(victima, "utf8")).toBe("no tocar");
    expect(readFileSync(ruta, "utf8")).toBe("a@x.example\n");
  });

  it("el archivo queda legible para el receptor aunque el comando corra con otra máscara", () => {
    const ruta = join(carpeta, "alias.txt");
    const antes = process.umask(0o077);
    try {
      escribirListaDeAlias(ruta, ["a@x.example"]);
    } finally {
      process.umask(antes);
    }
    expect(statSync(ruta).mode & 0o777).toBe(0o644);
  });

  it("al empezar limpia los temporales viejos que dejó un corte, y solo los de esa lista", () => {
    const ruta = join(carpeta, "alias.txt");
    for (const nombre of ["alias.txt.123.abc.tmp", "otra-cosa.tmp"]) writeFileSync(join(carpeta, nombre), "x");
    utimesSync(join(carpeta, "alias.txt.123.abc.tmp"), new Date(0), new Date(0));
    escribirListaDeAlias(ruta, ["a@x.example"]);
    expect(readdirSync(carpeta).sort()).toEqual(["alias.txt", "otra-cosa.tmp"]);
  });

  it("nunca deja la lista vacía ni escribe algo que el receptor leería mal", () => {
    const ruta = join(carpeta, "alias.txt");
    escribirListaDeAlias(ruta, ["a@x.example"]);
    expect(() => escribirListaDeAlias(ruta, [])).toThrow(ListaDeAliasVacia);
    for (const mala of ["a b@x", "#a@x", "a@x\nb@x"]) expect(() => escribirListaDeAlias(ruta, [mala])).toThrow(/escribir/);
    expect(readFileSync(ruta, "utf8")).toBe("a@x.example\n");
  });
});
