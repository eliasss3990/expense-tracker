/**
 * Lleva cada correo de la cola hasta su resultado. Primero se guarda lo decidido y después se borra el
 * correo: si algo se corta entremedio, el correo se vuelve a procesar y guardar es inofensivo.
 */
import { createHash } from "node:crypto";
import type { Sobre } from "../cola/colaDeCorreos.js";
import type { AvisoRecibido, Buzon } from "../buzon/buzon.js";
import type { AvisoDeOperacion } from "../decision/operacion.js";
import type { Decision, ModoDeFuente } from "../decision/tabla.js";
import { despuesDeFallar, despuesDeQuedarSinCupo } from "../ia/reintentos.js";
import type { Veredicto } from "../correo/firma.js";
import { memoriaVolatil, type Estado, type Memoria } from "./memoria.js";

export const MAX_INTENTOS_POR_CORREO = 5;
/** Un dominio cuyo DNS no responde en tanto tiempo se trata como firma que no se pudo comprobar. */
export const PLAZO_DEL_DNS_MS = 60 * 60_000;
const ESPERA_DEL_DNS_MS = 60_000;
const ESPERA_DEL_ENTORNO_MS = 60_000;
/** Errores de disco o de la base: el correo no tiene la culpa. */
const DEL_ENTORNO = new Set(["EIO", "ENOSPC", "EACCES", "EPERM", "EROFS", "EMFILE", "ENFILE", "EBUSY"]);
/** De la base: ocupada, bloqueada, sin memoria, de solo lectura, error de disco, sin lugar o sin poder abrirla. No las de datos. */
const SQLITE_DEL_ENTORNO = new Set([5, 6, 7, 8, 10, 13, 14]);
/** Si el disco o la base fallan con un mismo correo tanto tiempo, ya no se le puede echar la culpa a ellos. */
export const PLAZO_DEL_ENTORNO_MS = 24 * 60 * 60_000;

export interface Cola {
  listar(): Promise<string[]>;
  leer(id: string): Promise<{ sobre: Sobre; contenido: Buffer }>;
  borrar(id: string): Promise<void>;
  apartar(id: string): Promise<void>;
}

export interface Destino {
  readonly usuario: string;
  /** Un banco o comercio dado de alta; `undefined` si el remitente no lo está. */
  readonly modoDeLaFuente: ModoDeFuente | undefined;
}

/** Lo que sale de leer, interpretar y decidir un correo. */
export type Interpretacion =
  | {
      readonly tipo: "listo";
      readonly decision: Decision;
      /** Se le preguntó a la IA. Sin eso, que pase no prueba que ande. */
      readonly usoIa: boolean;
      readonly guardar: Omit<AvisoRecibido, "aviso" | "verificado"> & { readonly aviso: Omit<AvisoDeOperacion, "resolucion" | "confiable"> };
    }
  | { readonly tipo: "ia_caida" }
  | { readonly tipo: "sin_cupo" }
  /** Trae un código o una clave de seguridad: no se guarda lo que dice, solo de quién era y el asunto (en «descartados»). */
  | { readonly tipo: "secreto"; readonly sinContenido: Buffer }
  /** Ese correo en particular no se puede interpretar. */
  | { readonly tipo: "del_contenido"; readonly codigo: string };

export interface Retenido {
  /** El nombre en la cola: quien guarda lo usa para no repetir. */
  readonly id: string;
  readonly usuario: string;
  readonly tipo: "sospechoso" | "descartado";
  readonly motivos: readonly string[];
  readonly sobre: Sobre;
  readonly contenido: Buffer;
}

export interface Dependencias {
  readonly cola: Cola;
  readonly buzon: Pick<Buzon, "guardar">;
  readonly memoria?: Memoria;
  /** El remitente que dice el correo, sin comprobar: sirve para saber de qué fuente es y avisar si la firma no cierra. */
  remitenteDe(crudo: Buffer): string | undefined;
  /** Quién es el dueño del alias al que llegó, y qué se sabe del remitente verificado. */
  destinoDe(para: string, remitente: string | undefined): Destino | undefined;
  verificar(crudo: Buffer, recibido: number): Promise<Veredicto>;
  interpretar(correo: { usuario: string; sobre: Sobre; contenido: Buffer; veredicto: Veredicto; fuente: ModoDeFuente | undefined; huella: string; remitente: string | undefined }): Promise<Interpretacion>;
  retener(retenido: Retenido): Promise<void>;
  avisar(evento: string, datos: Readonly<Record<string, string | number>>): void;
  ahora(): number;
}

export type Resultado = "guardado" | "retenido" | "descartado" | "apartado" | "esperar_ia" | "esperar_cupo" | "esperar_dns" | "esperar_entorno" | "ausente" | "reintentar_luego";

export function comoAviso(decision: Decision, base: Extract<Interpretacion, { tipo: "listo" }>["guardar"]["aviso"]): AvisoDeOperacion {
  const confiable = decision.tipo === "gasto" || (decision.tipo === "anulacion" && decision.motivos.length === 0);
  const resolucion = decision.tipo === "gasto" ? "gasto" : decision.tipo === "candidato" ? "candidato" : "no_contado";
  return { ...base, resolucion, confiable };
}

function esDelEntorno(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, errcode, delEntorno } = error as { code?: unknown; errcode?: unknown; delEntorno?: unknown };
  // quien lo lanza ya sabe que no es culpa del correo (por ejemplo, el tope de retenidos de un usuario)
  return delEntorno === true || DEL_ENTORNO.has(String(code)) || (code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && SQLITE_DEL_ENTORNO.has(errcode & 0xff));
}
const terminado = (r: Resultado): boolean => r === "guardado" || r === "retenido" || r === "descartado";

export class Procesador {
  private readonly estado: Estado;
  private readonly memoria: Memoria;
  private corriendo: Promise<Resultado[]> | undefined;
  private repetir = false;
  private despertado = false;

  constructor(private readonly deps: Dependencias) {
    this.memoria = deps.memoria ?? memoriaVolatil();
    this.estado = this.memoria.cargar();
    // los que estaban en curso cuando el proceso murió: se cuentan cuando les toque, aunque haya otro reinicio antes
    if (this.estado.enCurso !== undefined) {
      this.estado.interrumpidos = [...new Set([...this.estado.interrumpidos, this.estado.enCurso])];
      this.estado.enCurso = undefined;
      this.guardarEstado();
    }
  }

  get iaDetenida(): boolean {
    return this.estado.detenida;
  }

  /** Un correo nuevo o «Reintentar»: se prueba de nuevo sin esperar, también si hay una pasada en curso. */
  despertar(): void {
    this.despertado = true;
    if (this.corriendo) this.repetir = true;
    else this.aplicarDespertar();
  }

  private aplicarDespertar(): void {
    this.despertado = false;
    this.estado.esperarHasta = 0;
    this.estado.detenida = false;
    this.guardarEstado();
  }

  /** De a una pasada por vez: dos a la vez gastarían doble IA y contarían doble los intentos. */
  vuelta(): Promise<Resultado[]> {
    if (this.corriendo) {
      this.repetir = true;
      return this.corriendo;
    }
    const pasada = this.pasar()
      .catch((error: unknown) => {
        // listar la cola o anotar el estado pueden fallar: eso no tiene que tumbar a quien la pidió
        this.repetir = false;
        this.despertado = false;
        try {
          this.deps.avisar("error_en_la_pasada", { id: "-", motivo: error instanceof Error ? error.name : "error" });
        } catch {
          // ni siquiera avisar puede hacer rechazar la pasada
        }
        return [] as Resultado[];
      })
      .finally(() => {
        this.corriendo = undefined;
      });
    this.corriendo = pasada;
    return pasada;
  }

  /** Apagado ordenado: termina lo que está haciendo. Lo que no llegue a terminar no se le cuenta a ningún correo. */
  async detener(): Promise<void> {
    this.repetir = false;
    await this.corriendo?.catch(() => {});
    this.estado.enCurso = undefined;
    this.guardarEstado();
  }

  /**
   * Procesa lo que haya, del más viejo al más nuevo. Si la IA no responde con un correo, se prueba enseguida
   * con otro: si ese pasa usando la IA, el primero es el que la rompe y se le cuenta un intento; si también
   * falla, la caída es real y se espera.
   */
  private async pasar(): Promise<Resultado[]> {
    const resultados: Resultado[] = [];
    if (this.despertado) this.aplicarDespertar();
    let sospechoso: string | undefined;
    for (const id of await this.deps.cola.listar()) {
      const e = this.estado;
      if (e.detenida) break;
      if (sospechoso === undefined && this.deps.ahora() < e.esperarHasta) break;
      if (this.deps.ahora() < (e.intentos[id]?.noAntes ?? 0)) continue;
      let resultado: Resultado;
      try {
        if (e.interrumpidos.includes(id)) {
          // murió mientras lo procesaba: un correo que tumba el proceso no puede quedarse en bucle
          e.interrumpidos = e.interrumpidos.filter((x) => x !== id);
          const culpa = await this.fallo(id, "proceso_interrumpido");
          if (culpa === "apartado" || culpa === "reintentar_luego") {
            resultados.push(culpa);
            continue;
          }
        }
        resultado = await this.uno(id);
      } catch (error) {
        // apartar o escribir el estado también pueden fallar: eso no tiene que cortar la pasada
        this.deps.avisar("error_en_la_pasada", { id, motivo: error instanceof Error ? error.name : "error" });
        this.postergar(id);
        continue;
      }
      resultados.push(resultado);
      if (resultado === "esperar_ia") {
        if (sospechoso !== undefined) break;
        sospechoso = id;
      } else if (sospechoso !== undefined && terminado(resultado) && this.usoIa) {
        // otro correo pasó con la IA recién caída: no fue la caída
        this.estado.esperarHasta = 0;
        this.guardarEstado();
        const culpa = await this.fallo(sospechoso, "ia_sin_respuesta_solo_con_este").catch((error: unknown) => {
          this.deps.avisar("error_en_la_pasada", { id: sospechoso as string, motivo: error instanceof Error ? error.name : "error" });
          this.postergar(sospechoso as string);
          return undefined;
        });
        if (culpa) resultados.push(culpa);
        sospechoso = undefined;
      } else if (resultado === "esperar_cupo" || resultado === "esperar_entorno") {
        if (resultado === "esperar_cupo") break;
      }
    }
    if (this.repetir) {
      this.repetir = false;
      if (this.despertado) this.aplicarDespertar();
      resultados.push(...(await this.pasar()));
    }
    return resultados;
  }

  /** Si la última interpretación terminada consultó a la IA. */
  private usoIa = false;

  private async uno(id: string): Promise<Resultado> {
    const { cola } = this.deps;
    this.estado.enCurso = id;
    this.guardarEstado();
    try {
      let correo;
      try {
        correo = await cola.leer(id);
      } catch (error) {
        if (error instanceof Error && error.name === "CorreoIlegible") {
          await cola.apartar(id);
          this.limpiar(id);
          this.deps.avisar("correo_apartado", { id, motivo: "ilegible" });
          return "apartado";
        }
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          // se fue de la cola mientras tanto: no hay nada que contar
          this.limpiar(id);
          return "ausente";
        }
        throw error;
      }
      const resultado = await this.procesar(id, correo);
      if (terminado(resultado)) this.limpiar(id);
      return resultado;
    } catch (error) {
      if (esDelEntorno(error)) {
        const desde = (this.estado.entorno[id] ??= this.deps.ahora());
        // sin el mensaje: puede traer texto del correo
        // los que lanza el propio servidor llevan un texto fijo (nunca el del correo); los del sistema, su código
        const motivo = (error as { delEntorno?: unknown }).delEntorno === true ? (error as Error).message : String((error as { code?: unknown }).code);
        this.deps.avisar("entorno_con_problemas", { id, motivo });
        if (this.deps.ahora() - desde < PLAZO_DEL_ENTORNO_MS) {
          // espera solo ese correo: si el problema es suyo, los demás pasan; si es de todos, a todos les pasa lo mismo
          this.postergar(id);
          return "esperar_entorno";
        }
        // tanto tiempo con el mismo correo y los demás sin problema: ya es de él
      }
      return await this.fallo(id, error instanceof Error ? error.name : "error");
    } finally {
      this.estado.enCurso = undefined;
      this.guardarEstado();
    }
  }

  private async procesar(id: string, { sobre, contenido }: { sobre: Sobre; contenido: Buffer }): Promise<Resultado> {
    const { cola } = this.deps;
    const deps = this.deps;
    this.usoIa = false;
    let veredicto = await deps.verificar(contenido, sobre.recibido);
    if (veredicto.estado === "reintentar") {
      const desde = (this.estado.dns[id] ??= deps.ahora());
      if (deps.ahora() - desde < PLAZO_DEL_DNS_MS) {
        // el DNS no es culpa del correo: no cuenta como intento, y los demás siguen pasando
        this.estado.intentos[id] = { n: this.estado.intentos[id]?.n ?? 0, noAntes: deps.ahora() + ESPERA_DEL_DNS_MS };
        deps.avisar("dns_sin_respuesta", { id });
        return "esperar_dns";
      }
      // no se puede comprobar: nunca se registra solo
      veredicto = { estado: "sospechosa", motivo: "dns_sin_respuesta" };
    }
    // sin firma válida igual hace falta saber de qué fuente dice ser, para tratarlo como sospechoso y avisar
    const remitente = veredicto.estado === "valida" ? veredicto.remitente : deps.remitenteDe(contenido);
    const destino = deps.destinoDe(sobre.para, remitente);
    if (!destino) {
      // el receptor solo acepta alias dados de alta: si ya no existe, no hay a quién dárselo
      await cola.apartar(id);
      this.limpiar(id);
      deps.avisar("correo_apartado", { id, motivo: "sin_destino" });
      return "apartado";
    }

    // el mismo correo entregado dos veces tiene que dar la misma huella
    const huella = veredicto.estado === "valida" ? veredicto.huella : `sin-firma:${createHash("sha256").update(sobre.para).update("\0").update(contenido).digest("hex")}`;
    const interpretacion = await deps.interpretar({ usuario: destino.usuario, sobre, contenido, veredicto, fuente: destino.modoDeLaFuente, huella, remitente });
    const ahora = deps.ahora();
    switch (interpretacion.tipo) {
      case "ia_caida": {
        const plan = despuesDeFallar(this.estado.caida, ahora);
        this.estado.caida = plan.caida;
        this.estado.esperarHasta = plan.proximo ?? 0;
        if (plan.proximo === null) {
          this.estado.detenida = true;
          deps.avisar("ia_detenida", {});
        }
        return "esperar_ia";
      }
      case "sin_cupo": {
        const plan = despuesDeQuedarSinCupo(this.estado.caida, ahora);
        this.estado.caida = plan.caida;
        this.estado.esperarHasta = plan.proximo ?? 0;
        return "esperar_cupo";
      }
      case "del_contenido":
        return await this.fallo(id, interpretacion.codigo);
      case "secreto":
        // queda a la vista, sin el código: si fue un error, se nota
        await deps.retener({ id, usuario: destino.usuario, tipo: "descartado", motivos: ["codigo_de_seguridad"], sobre, contenido: interpretacion.sinContenido });
        await cola.borrar(id);
        deps.avisar("correo_con_codigo_descartado", { id });
        return "descartado";
      case "listo":
        break;
    }

    this.usoIa = interpretacion.usoIa;
    // si se le preguntó a la IA, anda; si no, no se sabe y no se toca el reloj de la caída
    if (interpretacion.usoIa) this.estado.caida = undefined;
    const { decision, guardar } = interpretacion;
    if (decision.tipo === "sospechoso" || decision.tipo === "descartado") {
      await deps.retener({ id, usuario: destino.usuario, tipo: decision.tipo, motivos: decision.motivos, sobre, contenido });
      await cola.borrar(id);
      return decision.tipo === "sospechoso" ? "retenido" : "descartado";
    }
    deps.buzon.guardar(destino.usuario, { ...guardar, aviso: comoAviso(decision, guardar.aviso), motivos: decision.motivos, verificado: veredicto.estado === "valida" });
    await cola.borrar(id);
    return "guardado";
  }

  /** Solo el correo que falla por su contenido, o por algo propio, gasta intentos; a los 5 se aparta. */
  private async fallo(id: string, motivo: string): Promise<Resultado> {
    const intentos = (this.estado.intentos[id]?.n ?? 0) + 1;
    this.deps.avisar("correo_fallido", { id, motivo, intentos });
    if (intentos < MAX_INTENTOS_POR_CORREO) {
      this.estado.intentos[id] = { n: intentos, noAntes: this.deps.ahora() + intentos * 60_000 };
      this.guardarEstado();
      return "reintentar_luego";
    }
    // primero se aparta: si falla, el contador sigue y se vuelve a intentar
    await this.deps.cola.apartar(id);
    this.limpiar(id);
    return "apartado";
  }

  private postergar(id: string): void {
    this.estado.intentos[id] = { n: this.estado.intentos[id]?.n ?? 0, noAntes: this.deps.ahora() + ESPERA_DEL_ENTORNO_MS };
  }

  private limpiar(id: string): void {
    delete this.estado.intentos[id];
    delete this.estado.dns[id];
    delete this.estado.entorno[id];
    this.estado.interrumpidos = this.estado.interrumpidos.filter((x) => x !== id);
    this.guardarEstado();
  }

  /** Que no se pueda anotar no cambia lo que pasó con el correo; se pierde, a lo sumo, un contador. */
  private guardarEstado(): void {
    try {
      this.memoria.guardar(this.estado);
    } catch (error) {
      this.deps.avisar("estado_sin_guardar", { motivo: error instanceof Error ? error.name : "error" });
    }
  }
}
