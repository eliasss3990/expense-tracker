import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Cada entrada es una versión del esquema; nunca se edita una ya publicada. */
const MIGRACIONES: readonly string[] = [
  `CREATE TABLE meta (clave TEXT PRIMARY KEY, valor TEXT NOT NULL) STRICT;
   CREATE TABLE secuencia (usuario TEXT PRIMARY KEY, ultima INTEGER NOT NULL, entregada INTEGER NOT NULL DEFAULT 0, confirmada INTEGER NOT NULL DEFAULT 0) STRICT;
   CREATE TABLE aviso (
     usuario    TEXT NOT NULL,
     huella     TEXT NOT NULL,
     movimiento TEXT NOT NULL,
     operacion  TEXT,
     datos      TEXT NOT NULL,
     PRIMARY KEY (usuario, huella)
   ) STRICT;
   CREATE INDEX aviso_de_movimiento ON aviso (usuario, movimiento);
   CREATE INDEX aviso_de_operacion ON aviso (usuario, operacion);
   CREATE TABLE movimiento (
     usuario TEXT NOT NULL,
     id      TEXT NOT NULL,
     version INTEGER NOT NULL,
     datos   TEXT NOT NULL,
     PRIMARY KEY (usuario, id)
   ) STRICT;
   CREATE UNIQUE INDEX movimiento_por_version ON movimiento (usuario, version);`,
];

export const VERSION_DEL_ESQUEMA = MIGRACIONES.length;

export function abrirBase(ruta: string): DatabaseSync {
  // antes de que SQLite lo cree con los permisos por defecto; los archivos del diario copian los suyos
  if (ruta !== ":memory:") closeSync(openSync(ruta, "a", 0o600));
  const db = new DatabaseSync(ruta);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    enTransaccion(db, () => {
      const { user_version: actual } = db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (actual > VERSION_DEL_ESQUEMA) throw new Error(`la base está en la versión ${actual} y este código solo llega a la ${VERSION_DEL_ESQUEMA}`);
      for (const sql of MIGRACIONES.slice(actual)) db.exec(sql);
      db.exec(`PRAGMA user_version = ${VERSION_DEL_ESQUEMA}`);
      // cambia al restaurar una copia: la app vuelve a bajar todo
      db.prepare("INSERT OR IGNORE INTO meta (clave, valor) VALUES ('epoca', ?)").run(randomUUID());
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** `IMMEDIATE`: la administración escribe desde otro proceso, y leer-y-después-escribir no puede cruzarse. */
export function enTransaccion<T>(db: DatabaseSync, hacer: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const resultado = hacer();
    db.exec("COMMIT");
    return resultado;
  } catch (error) {
    // con disco lleno o error de lectura SQLite ya deshizo: otro ROLLBACK taparía la causa
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
