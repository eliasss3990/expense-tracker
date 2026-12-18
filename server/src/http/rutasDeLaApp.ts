/** Lo que usa la app del celular. Todo filtrado por el usuario del token. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Buzon } from "../buzon/buzon.js";
import { ClaveNoSirve, type Cursor, type Retenidos, type TipoDeRetenido } from "../retenidos/retenidos.js";
import { NoExiste, type Usuario, type Usuarios } from "../usuarios/usuarios.js";
import { ErrorDeApi } from "./errores.js";
import { claveDeDireccion, LimiteDeFrecuencia } from "./limite.js";

declare module "fastify" {
  interface FastifyRequest {
    usuario?: Usuario;
  }
}

export interface DependenciasDeLaApp {
  readonly usuarios: Pick<Usuarios, "autenticar" | "fuentes">;
  readonly buzon: Pick<Buzon, "entregar" | "confirmar">;
  readonly retenidos: Pick<Retenidos, "listar">;
  readonly procesador: { readonly iaDetenida: boolean; despertar(): void; vuelta(): Promise<unknown> };
  /** Cuántos correos de este usuario esperan en la cola (los de otros no se cuentan). */
  pendientes(alias: string): Promise<number>;
  readonly dominio: string;
  readonly ahora: () => number;
}

const MAX_BYTES_DEL_CUERPO = 4 * 1024;
/** Credenciales falladas por dirección y minuto: pasado esto ni se mira el token. */
const MAX_FALLOS_POR_IP = 30;
const MAX_PEDIDOS_POR_USUARIO = 300;
const MINUTO_MS = 60_000;
/** «Reintentar» despierta a todos: una vez cada tanto por usuario, y no más seguido en total. */
const ENTRE_REINTENTOS_POR_USUARIO_MS = 30_000;
const ENTRE_REINTENTOS_MS = 5_000;
const MAX_TEXTO_DE_CONSULTA = 400;
const BEARER = /^Bearer ([A-Za-z0-9_-]{20,200})$/;
const ENTERO = /^\d{1,15}$/;
const TIPOS: readonly string[] = ["sospechoso", "descartado"];

const entero = (valor: unknown, nombre: string): number => {
  if (typeof valor !== "string" || !ENTERO.test(valor)) throw new ErrorDeApi(400, "pedido_invalido", `${nombre} tiene que ser un número entero`);
  return Number(valor);
};

/** El cursor de la lista de retenidos: opaco para la app. */
const codificar = (c: Cursor): string => Buffer.from(JSON.stringify([c.recibido, c.id])).toString("base64url");
function decodificar(texto: unknown): Cursor {
  if (typeof texto !== "string" || texto.length > MAX_TEXTO_DE_CONSULTA) throw new ErrorDeApi(400, "pedido_invalido", "el cursor no es válido");
  try {
    const [recibido, id] = JSON.parse(Buffer.from(texto, "base64url").toString("utf8")) as [unknown, unknown];
    if (typeof recibido === "number" && Number.isSafeInteger(recibido) && typeof id === "string" && id.length > 0 && id.length <= 200) return { recibido, id };
  } catch {
    // cae al error de abajo
  }
  throw new ErrorDeApi(400, "pedido_invalido", "el cursor no es válido");
}

export function registrarRutasDeLaApp(api: FastifyInstance, deps: DependenciasDeLaApp): void {
  const fallos = new LimiteDeFrecuencia(MAX_FALLOS_POR_IP, MINUTO_MS, deps.ahora);
  const porUsuario = new LimiteDeFrecuencia(MAX_PEDIDOS_POR_USUARIO, MINUTO_MS, deps.ahora);
  const reintentos = new Map<string, number>();
  let ultimoReintento = Number.NEGATIVE_INFINITY;

  void api.register(async (app) => {
    // «Reintentar» no lleva cuerpo: un tipo JSON con cuerpo vacío no puede hacerlo fallar. El resto, con el
    // lector de siempre, que rechaza «__proto__» y «constructor»
    const lector = app.getDefaultJsonParser("error", "error");
    app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: MAX_BYTES_DEL_CUERPO }, (pedido, cuerpo, hecho) => {
      if (cuerpo === "") return hecho(null, null);
      lector(pedido, cuerpo as string, hecho);
    });
    app.addHook("onRequest", async (pedido: FastifyRequest, respuesta: FastifyReply) => {
      // lo de un usuario no se guarda en ningún cache intermedio
      void respuesta.header("cache-control", "no-store");
      const token = BEARER.exec(pedido.headers.authorization ?? "")?.[1];
      const usuario = token === undefined ? undefined : deps.usuarios.autenticar(token);
      if (!usuario) {
        // detrás de un proxy la dirección puede ser la de todos: el freno solo toca a quien no trae un token que valga
        const ip = claveDeDireccion(pedido.ip);
        if (!fallos.tomar(ip)) throw new ErrorDeApi(429, "demasiados_pedidos", "demasiados intentos: esperar un minuto");
        throw new ErrorDeApi(401, "credencial_invalida", "la credencial falta, es incorrecta o ya no vale");
      }
      if (!porUsuario.tomar(usuario.id)) throw new ErrorDeApi(429, "demasiados_pedidos", "demasiados pedidos: esperar un minuto");
      pedido.usuario = usuario;
    });
    const opciones = { bodyLimit: MAX_BYTES_DEL_CUERPO };
    const de = (pedido: FastifyRequest): Usuario => pedido.usuario as Usuario;
    const texto = (valor: unknown, nombre: string): string | undefined => {
      if (valor === undefined) return undefined;
      if (typeof valor !== "string" || valor.length > MAX_TEXTO_DE_CONSULTA) throw new ErrorDeApi(400, "pedido_invalido", `${nombre} no es válido`);
      return valor;
    };

    app.get("/v1/estado", async (pedido) => ({
      alias: `${de(pedido).alias}@${deps.dominio}`,
      // la IA es la de todos; los pendientes, solo los suyos
      ia: { detenida: deps.procesador.iaDetenida },
      cola: { pendientes: await deps.pendientes(de(pedido).alias) },
    }));

    app.get("/v1/movimientos", async (pedido) => {
      const consulta = pedido.query as Record<string, unknown>;
      const desde = entero(consulta["desde"] ?? "0", "desde");
      const epoca = texto(consulta["epoca"], "epoca");
      // con un cursor y sin la época no se puede saber si es de antes de una restauración
      if (desde > 0 && epoca === undefined) throw new ErrorDeApi(400, "epoca_requerida", "con desde hace falta la época");
      const entrega = deps.buzon.entregar(de(pedido).id, desde, epoca);
      return { epoca: entrega.epoca, hasta: entrega.hasta, hay_mas: entrega.hayMas, movimientos: entrega.movimientos };
    });

    app.post("/v1/confirmacion", opciones, async (pedido, respuesta) => {
      const cuerpo = pedido.body as { epoca?: unknown; hasta?: unknown } | null;
      if (typeof cuerpo !== "object" || cuerpo === null || typeof cuerpo.epoca !== "string" || typeof cuerpo.hasta !== "number" || !Number.isSafeInteger(cuerpo.hasta)) {
        throw new ErrorDeApi(400, "pedido_invalido", "faltan epoca y hasta");
      }
      // con otra época, o más allá de lo entregado, la app baja todo de nuevo
      if (!deps.buzon.confirmar(de(pedido).id, cuerpo.epoca, cuerpo.hasta)) throw new ErrorDeApi(409, "epoca_distinta", "la época o la versión no coinciden: bajar desde 0");
      return respuesta.code(204).send();
    });

    app.get("/v1/retenidos", async (pedido) => {
      const consulta = pedido.query as Record<string, unknown>;
      const tipo = texto(consulta["tipo"], "tipo");
      const despues = texto(consulta["despues"], "despues");
      if (tipo !== undefined && !TIPOS.includes(tipo)) throw new ErrorDeApi(400, "pedido_invalido", "tipo tiene que ser sospechoso o descartado");
      try {
        const pagina = deps.retenidos.listar(de(pedido).id, tipo as TipoDeRetenido | undefined, deps.ahora(), despues === undefined ? undefined : decodificar(despues));
        return { retenidos: pagina.retenidos, ilegibles: pagina.ilegibles, siguiente: pagina.siguiente === undefined ? null : codificar(pagina.siguiente) };
      } catch (error) {
        // la clave mal puesta es del servidor, no de la app: se dice claro y sin detalle
        if (error instanceof ClaveNoSirve) throw new ErrorDeApi(503, "clave_no_sirve", "el servidor no puede abrir los correos retenidos");
        throw error;
      }
    });

    app.get("/v1/fuentes", async (pedido) => {
      try {
        return { fuentes: deps.usuarios.fuentes(de(pedido).id) };
      } catch (error) {
        // dado de baja justo ahora: su credencial ya no vale
        if (error instanceof NoExiste) throw new ErrorDeApi(401, "credencial_invalida", "la credencial falta, es incorrecta o ya no vale");
        throw error;
      }
    });

    app.post("/v1/ia/reintentar", opciones, async (pedido, respuesta) => {
      const t = deps.ahora();
      const suyo = reintentos.get(de(pedido).id);
      if ((suyo !== undefined && t - suyo < ENTRE_REINTENTOS_POR_USUARIO_MS) || t - ultimoReintento < ENTRE_REINTENTOS_MS) {
        throw new ErrorDeApi(429, "demasiado_seguido", "ya se pidió hace poco: esperar unos segundos");
      }
      deps.procesador.despertar();
      // recién ahora: si despertar falla, no se bloquea a nadie por algo que no se hizo
      reintentos.set(de(pedido).id, t);
      ultimoReintento = t;
      // la pasada sigue sola; que falle no es asunto de quien la pidió y no puede tumbar el servidor
      deps.procesador.vuelta().catch((error: unknown) => pedido.log.error({ err: error }, "pasada fallida"));
      return respuesta.code(202).send();
    });
  });
}
