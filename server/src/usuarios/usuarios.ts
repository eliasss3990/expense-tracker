/** Quién usa el servidor, con qué alias recibe y de qué fuentes. Todo se cambia por comando, nunca desde la app. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { enTransaccion } from "../buzon/base.js";
import type { ModoDeFuente } from "../decision/tabla.js";

const ALFABETO = "abcdefghijklmnopqrstuvwxyz234567";
const LARGO_DEL_ALIAS = 26;
const MAX_CUENTAS = 50;
const DIRECCION = /^[a-z0-9._%+-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TERMINACION = /^\d{1,8}$/;
const ENTIDAD = /^[\p{L}\p{N} ._&-]{1,60}$/u;
const DOMINIO = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export class DatoInvalido extends Error {
  override name = "DatoInvalido";
}
export class YaExiste extends Error {
  override name = "YaExiste";
}
export class NoExiste extends Error {
  override name = "NoExiste";
}

export interface CuentaPropia {
  readonly entidad: string;
  readonly terminacion: string;
}

export interface Usuario {
  readonly id: string;
  readonly correo: string;
  readonly nombre: string;
  readonly terminaciones: readonly string[];
  readonly cuentasPropias: readonly CuentaPropia[];
  readonly zonaHoraria: string;
  readonly alias: string;
}

export interface Fuente {
  readonly direccion: string;
  readonly dominio: string;
  readonly plantilla: string | null;
  readonly modo: ModoDeFuente;
}

export interface AltaDeUsuario {
  readonly correo: string;
  readonly nombre: string;
  readonly terminaciones: readonly string[];
  readonly cuentasPropias?: readonly CuentaPropia[];
  readonly zonaHoraria: string;
}

interface FilaDeUsuario {
  id: string;
  correo: string;
  nombre: string;
  terminaciones: string;
  cuentas_propias: string;
  zona_horaria: string;
  alias: string;
}

const huellaDe = (token: string): string => createHash("sha256").update(token).digest("hex");
const aUsuario = (f: FilaDeUsuario): Usuario => ({
  id: f.id,
  correo: f.correo,
  nombre: f.nombre,
  terminaciones: JSON.parse(f.terminaciones) as string[],
  cuentasPropias: JSON.parse(f.cuentas_propias) as CuentaPropia[],
  zonaHoraria: f.zona_horaria,
  alias: f.alias,
});

function exigir(condicion: boolean, mensaje: string): asserts condicion {
  if (!condicion) throw new DatoInvalido(mensaje);
}

/** El nombre canónico de una zona con nombre; `undefined` si no existe o es un desfase fijo. */
function zonaCanonica(zona: string): string | undefined {
  if (zona.length > 64 || /^[+-]/.test(zona) || !zona.includes("/")) return /^(UTC|GMT)$/i.test(zona) ? "UTC" : undefined;
  try {
    return new Intl.DateTimeFormat("es", { timeZone: zona }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Al azar y sin forma que se pueda adivinar: es lo único que protege la casilla del puerto 25. */
export const nuevoAlias = (): string => Array.from(randomBytes(LARGO_DEL_ALIAS), (b) => ALFABETO[b % 32]).join("");

export class Usuarios {
  /** `plantillas`: las que existen en el código; una fuente solo puede registrar sola con una de ellas. */
  constructor(
    private readonly db: DatabaseSync,
    private readonly plantillas: ReadonlySet<string>,
    private readonly ahora: () => number = Date.now,
    private readonly generarAlias: () => string = nuevoAlias,
  ) {}

  /** Todo lo que haga `hacer` se confirma junto o no se confirma; y dos procesos de administración se turnan. */
  transaccion<T>(hacer: () => T): T {
    return enTransaccion(this.db, hacer);
  }

  /** Devuelve el token una sola vez: acá solo queda su huella. */
  alta(datos: AltaDeUsuario): { usuario: Usuario; token: string } {
    const correo = datos.correo.trim().toLowerCase();
    exigir(DIRECCION.test(correo), "el correo no es válido");
    const nombre = datos.nombre.trim();
    exigir(nombre.length >= 1 && nombre.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(nombre), "el nombre no es válido");
    exigir(datos.terminaciones.length <= MAX_CUENTAS && datos.terminaciones.every((t) => TERMINACION.test(t)), "las terminaciones son de 1 a 8 dígitos");
    const propias = datos.cuentasPropias ?? [];
    exigir(propias.length <= MAX_CUENTAS && propias.every((c) => ENTIDAD.test(c.entidad.trim()) && /[\p{L}\p{N}]/u.test(c.entidad) && TERMINACION.test(c.terminacion)), "las cuentas propias necesitan entidad y terminación de 1 a 8 dígitos");
    const zona = zonaCanonica(datos.zonaHoraria.trim());
    exigir(zona !== undefined, "la zona horaria no existe (con nombre, como America/Asuncion)");
    const cuentas = [...new Map(propias.map((c) => [`${c.entidad.trim()}\0${c.terminacion}`, { entidad: c.entidad.trim(), terminacion: c.terminacion }])).values()];

    const id = randomUUID();
    // un alias o un token que choca (casi imposible) se vuelve a sortear; un correo repetido, no
    for (let intento = 0; ; intento++) {
      const token = randomBytes(32).toString("base64url");
      try {
        this.db
          .prepare("INSERT INTO usuario (id, correo, nombre, terminaciones, cuentas_propias, zona_horaria, alias, hash_token, creado_en) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(id, correo, nombre, JSON.stringify([...new Set(datos.terminaciones)]), JSON.stringify(cuentas), zona, this.generarAlias(), huellaDe(token), this.ahora());
        return { usuario: this.porId(id) as Usuario, token };
      } catch (error) {
        const mensaje = (error as Error).message;
        if (/usuario\.correo/.test(mensaje)) throw new YaExiste("ya hay un usuario con ese correo");
        if (!/UNIQUE/i.test(mensaje) || intento >= 4) throw error;
      }
    }
  }

  /** `undefined` si el token no es de nadie. Se compara por su huella, nunca el token mismo. */
  autenticar(token: string): Usuario | undefined {
    if (token.length < 20 || token.length > 200) return undefined;
    const f = this.db.prepare("SELECT * FROM usuario WHERE hash_token = ?").get(huellaDe(token)) as FilaDeUsuario | undefined;
    return f && aUsuario(f);
  }

  /** El token anterior deja de valer en el acto. */
  rotarToken(usuarioId: string): string {
    const token = randomBytes(32).toString("base64url");
    const { changes } = this.db.prepare("UPDATE usuario SET hash_token = ? WHERE id = ?").run(huellaDe(token), usuarioId);
    if (Number(changes) === 0) throw new NoExiste("no existe ese usuario");
    return token;
  }

  porId(id: string): Usuario | undefined {
    const f = this.db.prepare("SELECT * FROM usuario WHERE id = ?").get(id) as FilaDeUsuario | undefined;
    return f && aUsuario(f);
  }

  listar(): Usuario[] {
    return (this.db.prepare("SELECT * FROM usuario ORDER BY creado_en, id").all() as unknown as FilaDeUsuario[]).map(aUsuario);
  }

  /** Dueño de una casilla, o `undefined`. El receptor ya filtró; esto decide a quién va el correo. */
  porAlias(alias: string): Usuario | undefined {
    const f = this.db.prepare("SELECT * FROM usuario WHERE alias = ?").get(alias.toLowerCase()) as FilaDeUsuario | undefined;
    return f && aUsuario(f);
  }

  /** Todas las direcciones que tienen que aceptarse, para la lista del receptor. */
  direcciones(dominio: string): string[] {
    const d = dominio.trim().toLowerCase();
    // un dominio mal escrito daría una lista bien formada que no tiene ninguna casilla real
    exigir(DOMINIO.test(d), "el dominio de las casillas no es válido");
    return (this.db.prepare("SELECT alias FROM usuario ORDER BY alias").all() as { alias: string }[]).map((f) => `${f.alias}@${d}`);
  }

  // --- fuentes

  /** Nace en observación: todo lo que traiga es candidato hasta que se la pase a automático. */
  altaDeFuente(usuarioId: string, direccion: string, plantilla: string | null): Fuente {
    const dir = direccion.trim().toLowerCase();
    exigir(DIRECCION.test(dir), "la dirección de la fuente no es válida");
    if (plantilla !== null) exigir(this.plantillas.has(plantilla), `no existe la plantilla ${plantilla}`);
    if (!this.porId(usuarioId)) throw new NoExiste("no existe ese usuario");
    try {
      this.db.prepare("INSERT INTO fuente (usuario, direccion, dominio, plantilla, modo) VALUES (?, ?, ?, ?, 'observacion')").run(usuarioId, dir, dir.slice(dir.indexOf("@") + 1), plantilla);
    } catch (error) {
      if (/UNIQUE|PRIMARY/i.test((error as Error).message)) throw new YaExiste("esa fuente ya está dada de alta");
      throw error;
    }
    return this.fuente(usuarioId, dir) as Fuente;
  }

  /** `automatico` exige plantilla; pasar a otro modo siempre se puede. */
  cambiarModo(usuarioId: string, direccion: string, modo: ModoDeFuente): Fuente {
    enTransaccion(this.db, () => {
      const f = this.fuente(usuarioId, direccion);
      if (!f) throw new NoExiste("no existe esa fuente");
      exigir(modo !== "automatico" || (f.plantilla !== null && this.plantillas.has(f.plantilla)), "para registrar solo hace falta una plantilla que exista");
      this.db.prepare("UPDATE fuente SET modo = ? WHERE usuario = ? AND direccion = ?").run(modo, usuarioId, f.direccion);
    });
    return this.fuente(usuarioId, direccion) as Fuente;
  }

  ponerPlantilla(usuarioId: string, direccion: string, plantilla: string): Fuente {
    exigir(this.plantillas.has(plantilla), `no existe la plantilla ${plantilla}`);
    const { changes } = this.db.prepare("UPDATE fuente SET plantilla = ? WHERE usuario = ? AND direccion = ?").run(plantilla, usuarioId, direccion.trim().toLowerCase());
    if (Number(changes) === 0) throw new NoExiste("no existe esa fuente");
    return this.fuente(usuarioId, direccion) as Fuente;
  }

  /** Exacta por dirección: un dominio parecido no es la fuente. */
  fuente(usuarioId: string, direccion: string): Fuente | undefined {
    return this.db.prepare("SELECT direccion, dominio, plantilla, modo FROM fuente WHERE usuario = ? AND direccion = ?").get(usuarioId, direccion.trim().toLowerCase()) as Fuente | undefined;
  }

  fuentes(usuarioId: string): Fuente[] {
    if (!this.porId(usuarioId)) throw new NoExiste("no existe ese usuario");
    return this.db.prepare("SELECT direccion, dominio, plantilla, modo FROM fuente WHERE usuario = ? ORDER BY direccion").all(usuarioId) as unknown as Fuente[];
  }
}
