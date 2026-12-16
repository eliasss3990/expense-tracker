import { verificarCarpetaDeDatos } from "./almacen/carpetaDeDatos.js";
import { leerConfiguracion } from "./configuracion.js";
import { apagar } from "./apagado.js";
import { crearApi } from "./http/api.js";

/** Tiempo que se le da a lo que está en curso antes de cortarlo al apagar. */
const PLAZO_DE_APAGADO_MS = 10_000;

function fallar(mensaje: string): never {
  process.stderr.write(`${mensaje}\n`);
  process.exit(1);
}

try {
  const configuracion = leerConfiguracion(process.env);
  await verificarCarpetaDeDatos(configuracion.carpetaDeDatos);
  const api = crearApi(configuracion.nivelDeLog);

  const alApagar = (): void => {
    apagar(api, PLAZO_DE_APAGADO_MS).then(() => process.exit(0), () => process.exit(1));
  };
  process.once("SIGTERM", alApagar);
  process.once("SIGINT", alApagar);

  await api.listen({ port: configuracion.puerto, host: "0.0.0.0" });
} catch (error) {
  fallar(`no se pudo arrancar: ${error instanceof Error ? error.message : String(error)}`);
}
