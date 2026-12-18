import { existsSync } from "node:fs";
import { join } from "node:path";
import { ejecutar, UsoIncorrecto } from "./admin/comandos.js";
import { abrirBase } from "./buzon/base.js";
import { NOMBRES_DE_PLANTILLAS } from "./plantillas/nombres.js";
import { Usuarios } from "./usuarios/usuarios.js";

/** Se corre dentro del contenedor: `node dist/admin.js <comando>`. */
const carpeta = (process.env["DATA_DIR"] ?? "").trim();
const dominio = (process.env["MAIL_DOMAIN"] ?? "").trim();
const lista = (process.env["ALIAS_FILE"] ?? "").trim();
if (carpeta === "" || dominio === "" || lista === "") {
  console.error("faltan DATA_DIR, MAIL_DOMAIN o ALIAS_FILE");
  process.exit(2);
}
const rutaDeLaBase = join(carpeta, "servidor.db");
// una carpeta equivocada crearía una base vacía y el alta pisaría la lista de casillas de verdad
if (!existsSync(rutaDeLaBase) && process.env["ADMIN_PRIMERA_VEZ"] !== "1") {
  console.error("no existe servidor.db en DATA_DIR: revisar que sea la carpeta correcta (la primera vez, ADMIN_PRIMERA_VEZ=1)");
  process.exit(2);
}
let db: ReturnType<typeof abrirBase> | undefined;
try {
  db = abrirBase(rutaDeLaBase);
  console.log(ejecutar(process.argv.slice(2), { usuarios: new Usuarios(db, NOMBRES_DE_PLANTILLAS), dominio, rutaDeLaLista: lista }));
} catch (error) {
  // sin el mensaje de un error inesperado: puede traer datos; los de uso y de datos son para quien administra
  const conocido = error instanceof Error && ["UsoIncorrecto", "DatoInvalido", "YaExiste", "NoExiste", "ListaDeAliasVacia"].includes(error.name);
  // de lo inesperado, solo un código seguro: el mensaje podría traer datos
  const codigo = String((error as { code?: unknown }).code ?? (error as Error).name ?? "error");
  console.error(conocido ? (error as Error).message : `falló el comando (${/^[A-Za-z0-9_]{1,40}$/.test(codigo) ? codigo : "error"})`);
  process.exitCode = error instanceof UsoIncorrecto ? 2 : 1;
} finally {
  db?.close();
}
