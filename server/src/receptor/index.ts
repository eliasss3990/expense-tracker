import { readFile } from "node:fs/promises";
import { ColaDeCorreos } from "../cola/colaDeCorreos.js";
import { Alias } from "./alias.js";
import { leerConfiguracionDelReceptor } from "./configuracion.js";
import { OrigenGoogle } from "./origenGoogle.js";
import { crearReceptor } from "./receptor.js";

// Medido con el peor mensaje (todo líneas con punto): 3 MB y 2 a la vez llegan a ~125 MB de memoria con
// --max-old-space-size=64, así que el contenedor necesita 192 MB
const MAX_BYTES_POR_CORREO = 3 * 1024 * 1024;
const LIMITES_DE_COLA = { maxCorreos: 500, maxBytes: 200 * 1024 * 1024, maxBytesPorCorreo: MAX_BYTES_POR_CORREO };
const PLAZO_DE_APAGADO_MS = 10_000;

const registrar = (mensaje: string): void => {
  process.stdout.write(`${new Date().toISOString()} ${mensaje}\n`);
};

try {
  const c = leerConfiguracionDelReceptor(process.env);
  const cola = new ColaDeCorreos(c.carpetaDeCola, LIMITES_DE_COLA);
  await cola.preparar();
  const tls = c.certificado && { key: await readFile(c.certificado.key), cert: await readFile(c.certificado.cert) };
  const origen = c.soloGoogle ? new OrigenGoogle(undefined, undefined, registrar) : undefined;
  // con los rangos cargados antes de escuchar, los ajenos se rechazan desde la primera conexión
  await origen?.permite("127.0.0.1").catch(() => {});
  const receptor = crearReceptor({
    cola,
    alias: new Alias(c.archivoDeAlias),
    nombre: c.nombre,
    ...(origen && { origen }),
    maxBytes: MAX_BYTES_POR_CORREO,
    // las conexiones cuestan poco; la memoria la acotan los mensajes a la vez
    maxConexiones: 50,
    maxConexionesPorIp: 4,
    maxMensajesALaVez: 2,
    maxMensajesPorIp: 1,
    // 3 MB en un minuto es una conexión muy lenta: más que eso es retener el lugar
    plazoDeDatosMs: 60_000,
    duracionMaximaMs: 5 * 60_000,
    silencioMaximoMs: 60_000,
    ...(tls && { tls }),
    registrar,
  });
  await new Promise<void>((listo, fallo) => {
    receptor.server.once("error", fallo);
    receptor.listen(c.puerto, "0.0.0.0", listo);
  });
  registrar(`escuchando en ${c.puerto}${tls ? " con STARTTLS" : ""}${c.soloGoogle ? "" : " ACEPTANDO CUALQUIER ORIGEN"}`);

  const apagar = (): void => {
    setTimeout(() => process.exit(0), PLAZO_DE_APAGADO_MS).unref();
    receptor.close(() => process.exit(0));
  };
  process.once("SIGTERM", apagar);
  process.once("SIGINT", apagar);
} catch (error) {
  process.stderr.write(`no se pudo arrancar: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
