/**
 * De un correo de la cola a lo que hay que hacer con él: lo lee en el proceso aislado, descarta los códigos de seguridad,
 * le pide los datos a la IA, y la tabla de decisión resuelve. Cada paso que falla dice si es del correo o del servicio.
 */
import type { CorreoLeido } from "../correo/analizador.js";
import { AnalisisFallido } from "../correo/analizador.js";
import { decidir, type Decision, type ModoDeFuente, type Motivo } from "../decision/tabla.js";
import type { PedidoDeInterpretacion, RespuestaDeIa } from "../ia/cliente.js";
import type { Interpretacion } from "../procesador/procesador.js";
import { esCorreoConCodigo, sinElCodigo } from "./codigos.js";
import { ESQUEMA_DEL_CORREO, leerLecturaDelCorreo } from "./esquema.js";
import { TAREA_DEL_CORREO } from "./instrucciones.js";

export interface DatosDelUsuario {
  readonly correo: string;
  readonly zonaHoraria: string;
}

export interface DependenciasDeInterpretacion {
  analizar(crudo: Buffer): Promise<CorreoLeido>;
  pedirALaIa(pedido: PedidoDeInterpretacion): Promise<RespuestaDeIa>;
  usuario(id: string): DatosDelUsuario | undefined;
}

type Entrada = Parameters<import("../procesador/procesador.js").Dependencias["interpretar"]>[0];

const sinDatos = (decision: Decision, fuente: string, huella: string, usoIa = false): Extract<Interpretacion, { tipo: "listo" }> => ({
  tipo: "listo",
  decision,
  usoIa,
  // sin fecha: no hay una; la de llegada del correo no es la de la operación
  guardar: { fuente, numero: null, huella, aviso: { estado: "cargada", importe: null, moneda: null, fecha: null, contraparte: "", detalle: "" }, tipo: "otro", direccion: null, categoria: null, motivos: [] },
});

/** Un correo mínimo y conocido: sirve para saber si el analizador anda, cuando falla con un correo de verdad. */
const CORREO_DE_CONTROL = Buffer.from("From: control@ejemplo.example\r\nTo: control@ejemplo.example\r\nSubject: control\r\nContent-Type: text/plain\r\n\r\nmonto 1");

/** Lo que el servicio de IA rechaza por el contenido de este correo; el resto de los rechazos son del servicio. */
const DEL_CONTENIDO = new Set(["contexto_excedido", "resultado_demasiado_largo", "resultado_invalido", "http_413"]);

/** Lo que falla por el correo mismo y no dice nada del estado del analizador: no hace falta el correo de control. */
const SOLO_DEL_CORREO = new Set(["ilegible", "entrada_enorme"]);

/** La fecha y hora como se vería en la zona del titular, para que la IA saque el año de ahí y no del UTC. */
function fechaLocal(instante: Date, zona: string): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: zona, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(instante);
  const v = (t: string): string => p.find((x) => x.type === t)?.value ?? "";
  return `${v("year")}-${v("month")}-${v("day")} ${v("hour")}:${v("minute")}`;
}

/** Un fallo del servicio, no del correo: el procesador espera sin gastarle intentos. */
const delEntorno = (mensaje: string): Error => Object.assign(new Error(mensaje), { delEntorno: true });

export function crearInterpretador(deps: DependenciasDeInterpretacion): (entrada: Entrada) => Promise<Interpretacion> {
  return async ({ usuario, sobre, contenido, veredicto, fuente, huella, remitente: dicho }) => {
    const titular = deps.usuario(usuario);
    if (!titular) throw delEntorno("usuario sin datos");
    const firma = veredicto.estado === "valida" ? "valida" : "sospechosa";
    const recibido = new Date(sobre.recibido);
    // la dirección ya resuelta por quien lo recibió (la del From firmado o, sin firma, la que dice el correo); nunca una sacada del texto a ojo
    const remitente = veredicto.estado === "valida" ? veredicto.remitente : (dicho ?? "desconocido");

    // sin firma de quien dice ser, o de una fuente bloqueada, no hace falta leerlo ni preguntarle a nadie
    const previa = decidir({ firma, fuente: fuente as ModoDeFuente | undefined, plantilla: undefined, ia: null, dirigidoAlTitular: false, recibido });
    // (el correo se retiene tal cual, y si traía una clave queda ahí: es una firma que no cierra, y se puede mirar)
    if (previa.tipo === "sospechoso" || previa.tipo === "descartado") return sinDatos(previa, remitente, huella);

    // los motivos que ya tiene por su origen (fuente desconocida, en observación…); el de «sin respuesta de la IA» no, que todavía no se preguntó
    const porOrigen = (previa.motivos as readonly Motivo[]).filter((m) => m !== "ia_no_valida");
    let correo: CorreoLeido;
    try {
      correo = await deps.analizar(contenido);
    } catch (error) {
      if (error instanceof AnalisisFallido) {
        // quedarse sin lugar o sin poder arrancar el proceso es del servidor; lo demás, del correo
        if (error.motivo === "no_arranco" || error.motivo === "cola_llena") throw delEntorno(`analizador no disponible (${error.motivo})`);
        // un fallo que no es del correo (un despliegue roto, un equipo ahogado) los rompería a todos: con un correo de control se distingue
        if (!SOLO_DEL_CORREO.has(error.motivo)) {
          const anda = await deps.analizar(CORREO_DE_CONTROL).then(() => true, () => false);
          if (!anda) throw delEntorno("el analizador no funciona");
        }
        return { tipo: "del_contenido", codigo: `analisis_${error.motivo}` };
      }
      throw error;
    }

    if (esCorreoConCodigo(correo.asunto, correo.texto)) return { tipo: "secreto", sinContenido: sinElCodigo(correo.de || remitente, correo.asunto) };
    // sin nada que leer igual se muestra, con los motivos que ya tenía por su origen
    if (correo.texto === "") return sinDatos({ tipo: "candidato", motivos: [...porOrigen, "sin_texto"] }, remitente, huella);

    const respuesta = await deps.pedirALaIa({
      id: huella.slice(0, 100),
      tarea: TAREA_DEL_CORREO,
      texto: `Asunto: ${correo.asunto}\nDe: ${correo.de}\n\n${correo.texto}`,
      datos: { fecha_de_recepcion: recibido.toISOString(), fecha_local_de_recepcion: fechaLocal(recibido, titular.zonaHoraria), zona_horaria: titular.zonaHoraria },
      esquema: ESQUEMA_DEL_CORREO,
    });
    if (respuesta.tipo === "caido") return { tipo: "ia_caida" };
    if (respuesta.tipo === "sin_cupo") return { tipo: "sin_cupo" };
    // un pedido mal armado lo rompería para todos los correos: se trata como un servicio que no responde, y se ve
    if (respuesta.tipo === "rechazado" && !DEL_CONTENIDO.has(respuesta.codigo)) return { tipo: "ia_caida" };
    const lectura = respuesta.tipo === "rechazado" ? undefined : leerLecturaDelCorreo(respuesta.resultado, titular.zonaHoraria);
    // una respuesta que no sirve no es culpa del correo ni lo deja sin ver: queda como candidato, sin datos, y se dice por qué
    if (!lectura) return sinDatos({ tipo: "candidato", motivos: [...porOrigen, "ia_no_valida"] }, remitente, huella, true);

    const dirigidoAlTitular = correo.paraDirecciones.includes(titular.correo.toLowerCase());
    let decision = decidir({ firma, fuente: fuente as ModoDeFuente | undefined, plantilla: undefined, ia: { esMovimiento: lectura.esMovimiento, direccion: lectura.direccion, importe: lectura.importe }, dirigidoAlTitular, recibido });
    // con parte del texto cortado, lo que se vio no alcanza para registrar solo, y quien lo revise tiene que saberlo
    if (correo.truncado && (decision.tipo === "gasto" || decision.tipo === "anulacion" || decision.tipo === "candidato")) {
      decision = { tipo: "candidato", motivos: [...new Set<Motivo>([...(decision.motivos as readonly Motivo[]), "texto_cortado"])] };
    }
    return {
      tipo: "listo",
      decision,
      usoIa: true,
      guardar: {
        fuente: remitente,
        numero: lectura.numero,
        huella,
        aviso: { estado: lectura.estado, importe: lectura.importe, moneda: lectura.moneda, fecha: lectura.fecha, contraparte: lectura.contraparte, detalle: lectura.detalle },
        tipo: lectura.tipo,
        direccion: lectura.direccion,
        categoria: null,
        motivos: [],
      },
    };
  };
}
