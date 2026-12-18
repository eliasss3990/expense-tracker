/** Los comandos de administración. Devuelven el texto a mostrar; el token solo aparece al darlo de alta o rotarlo. */
import type { ModoDeFuente } from "../decision/tabla.js";
import { casillasEscritas, escribirListaDeAlias } from "../usuarios/archivoDeAlias.js";
import { DatoInvalido, NoExiste, type CuentaPropia, type Usuarios } from "../usuarios/usuarios.js";

export interface Entorno {
  readonly usuarios: Usuarios;
  /** Dominio de las casillas (el que apunta al servidor). */
  readonly dominio: string;
  readonly rutaDeLaLista: string;
}

export class UsoIncorrecto extends Error {
  override name = "UsoIncorrecto";
}

const MODOS: readonly ModoDeFuente[] = ["observacion", "automatico", "bloqueada"];

export const AYUDA = `Uso:
  usuario alta --correo <dirección> --nombre <nombre> --zona <zona> [--terminaciones 1234,5678] [--cuenta "Banco:9999"]...
  usuario listar
  usuario alias <id>                       (la casilla de reenvío; no se muestra en el listado)
  usuario token <id>                       (el token anterior deja de valer)
  fuente alta <id> <dirección> [--plantilla <nombre>]
  fuente modo <id> <dirección> <observacion|automatico|bloqueada>
  fuente plantilla <id> <dirección> <nombre>
  fuente listar <id>
  alias escribir                           (vuelve a escribir la lista del receptor)`;

/** `--clave valor` (repetible) y el resto como posicionales. */
function leerArgumentos(args: readonly string[]): { posicionales: string[]; opciones: Map<string, string[]> } {
  const posicionales: string[] = [];
  const opciones = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!a.startsWith("--")) {
      posicionales.push(a);
      continue;
    }
    const valor = args[i + 1];
    if (valor === undefined || valor.startsWith("--")) throw new UsoIncorrecto(`falta el valor de ${a}`);
    opciones.set(a.slice(2), [...(opciones.get(a.slice(2)) ?? []), valor]);
    i += 1;
  }
  return { posicionales, opciones };
}

const unica = (o: Map<string, string[]>, nombre: string): string | undefined => {
  const valores = o.get(nombre);
  if (valores && valores.length > 1) throw new UsoIncorrecto(`--${nombre} va una sola vez`);
  return valores?.[0];
};
const requerida = (o: Map<string, string[]>, nombre: string): string => {
  const v = unica(o, nombre);
  if (v === undefined) throw new UsoIncorrecto(`falta --${nombre}`);
  return v;
};

function cuentaPropia(texto: string): CuentaPropia {
  const corte = texto.lastIndexOf(":");
  if (corte < 1) throw new DatoInvalido(`la cuenta «${texto}» tiene que ser Entidad:terminación`);
  return { entidad: texto.slice(0, corte).trim(), terminacion: texto.slice(corte + 1).trim() };
}

/** Cada comando dice qué opciones y cuántos valores admite: lo demás es un error de tipeo, no se ignora. */
const FORMA: Record<string, { opciones: readonly string[]; valores: number }> = {
  "usuario alta": { opciones: ["correo", "nombre", "zona", "terminaciones", "cuenta", "forzar"], valores: 0 },
  "usuario listar": { opciones: [], valores: 0 },
  "usuario alias": { opciones: [], valores: 1 },
  "usuario token": { opciones: [], valores: 1 },
  "fuente alta": { opciones: ["plantilla"], valores: 2 },
  "fuente modo": { opciones: [], valores: 3 },
  "fuente plantilla": { opciones: [], valores: 3 },
  "fuente listar": { opciones: [], valores: 1 },
  "alias escribir": { opciones: ["forzar"], valores: 0 },
};

export function ejecutar(args: readonly string[], entorno: Entorno): string {
  const { usuarios } = entorno;
  const { posicionales, opciones } = leerArgumentos(args);
  const [grupo, accion, ...resto] = posicionales;
  const forma = FORMA[`${grupo} ${accion}`];
  if (forma) {
    for (const nombre of opciones.keys()) if (!forma.opciones.includes(nombre)) throw new UsoIncorrecto(`--${nombre} no es una opción de «${grupo} ${accion}»`);
    if (resto.length > forma.valores) throw new UsoIncorrecto(`«${grupo} ${accion}» lleva ${forma.valores} valor(es) y se pasaron ${resto.length}`);
  }
  const forzar = unica(opciones, "forzar") !== undefined;
  const escribirLista = (): void => {
    const nuevas = usuarios.direcciones(entorno.dominio);
    // una lista con casillas que esta base no tiene suele ser la base o la carpeta equivocada, no un descuido
    const ajenas = casillasEscritas(entorno.rutaDeLaLista).filter((c) => !nuevas.includes(c));
    if (ajenas.length > 0 && !forzar) throw new DatoInvalido(`la lista actual tiene ${ajenas.length} casilla(s) que esta base no conoce: ¿es la carpeta de datos correcta? Con --forzar si se quiere reemplazarla`);
    escribirListaDeAlias(entorno.rutaDeLaLista, nuevas);
  };
  const requerido = (i: number, nombre: string): string => resto[i] ?? ((): never => { throw new UsoIncorrecto(`falta ${nombre}`); })();

  switch (`${grupo} ${accion}`) {
    case "usuario alta": {
      // el alta y la lista van juntas: si la lista no se puede escribir, el usuario no se crea
      let nuevo;
      try {
        nuevo = usuarios.transaccion(() => {
          const creado = usuarios.alta({
            correo: requerida(opciones, "correo"),
            nombre: requerida(opciones, "nombre"),
            zonaHoraria: requerida(opciones, "zona"),
            terminaciones: (unica(opciones, "terminaciones") ?? "").split(",").map((t) => t.trim()).filter((t) => t !== ""),
            cuentasPropias: (opciones.get("cuenta") ?? []).map(cuentaPropia),
          });
          // la casilla tiene que existir en la lista antes de que se la den a Gmail
          escribirLista();
          return creado;
        });
      } catch (error) {
        // si el archivo ya se cambió y la base no, que el receptor no acepte una casilla sin dueño
        try {
          if (usuarios.listar().length > 0) escribirListaDeAlias(entorno.rutaDeLaLista, usuarios.direcciones(entorno.dominio));
        } catch {
          // ya se informa el error original
        }
        throw error;
      }
      const { usuario, token } = nuevo;
      return [
        `Usuario ${usuario.id} dado de alta.`,
        `Casilla para el reenvío de Gmail: ${usuario.alias}@${entorno.dominio}`,
        `Token de la app (se muestra una sola vez): ${token}`,
      ].join("\n");
    }
    case "usuario listar":
      // sin la casilla: es lo único que protege el puerto 25 y no tiene que quedar en cada registro de pantalla
      return usuarios.listar().map((u) => `${u.id}  ${u.correo}  ${u.nombre}`).join("\n") || "No hay usuarios.";
    case "usuario alias": {
      const u = usuarios.porId(requerido(0, "el id del usuario"));
      if (!u) throw new NoExiste("no existe ese usuario");
      return `${u.alias}@${entorno.dominio}`;
    }
    case "usuario token":
      return `Token nuevo (se muestra una sola vez; el anterior ya no sirve): ${usuarios.rotarToken(requerido(0, "el id del usuario"))}`;
    case "fuente alta": {
      const f = usuarios.altaDeFuente(requerido(0, "el id del usuario"), requerido(1, "la dirección"), unica(opciones, "plantilla") ?? null);
      return `Fuente ${f.direccion} dada de alta en observación: todo lo que traiga será candidato.`;
    }
    case "fuente modo": {
      const modo = requerido(2, "el modo") as ModoDeFuente;
      if (!MODOS.includes(modo)) throw new UsoIncorrecto(`el modo tiene que ser ${MODOS.join(", ")}`);
      const f = usuarios.cambiarModo(requerido(0, "el id del usuario"), requerido(1, "la dirección"), modo);
      return `Fuente ${f.direccion}: ${f.modo}.`;
    }
    case "fuente plantilla": {
      const f = usuarios.ponerPlantilla(requerido(0, "el id del usuario"), requerido(1, "la dirección"), requerido(2, "la plantilla"));
      return `Fuente ${f.direccion}: plantilla ${f.plantilla}.`;
    }
    case "fuente listar":
      return usuarios.fuentes(requerido(0, "el id del usuario")).map((f) => `${f.direccion}  ${f.modo}  ${f.plantilla ?? "sin plantilla"}`).join("\n") || "No hay fuentes.";
    case "alias escribir":
      usuarios.transaccion(escribirLista);
      return `Lista de alias escrita (${usuarios.listar().length}).`;
    default:
      throw new UsoIncorrecto(AYUDA);
  }
}
