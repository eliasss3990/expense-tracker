import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { leerHasta } from "../archivos/leerHasta.js";

/** Alcanza para decenas de miles de casillas. */
const MAX_BYTES_DE_LA_LISTA = 1024 * 1024;

/** La lista no se puede leer o está vacía: no se sabe quién existe, así que no se rechaza nada en firme. */
export class ListaDeAliasNoDisponible extends Error {
  override name = "ListaDeAliasNoDisponible";
}

/**
 * Direcciones que reciben correo, una por línea y con salto al final. La escribe el servidor (temporal y
 * renombrado); el receptor solo la lee. «postmaster» a secas solo se acepta si está en la lista.
 */
export class Alias {
  private leido: { marca: string; direcciones: ReadonlySet<string> } | undefined;

  constructor(private readonly ruta: string) {}

  async existe(direccion: string): Promise<boolean> {
    return (await this.direcciones()).has(direccion.toLowerCase());
  }

  private async direcciones(): Promise<ReadonlySet<string>> {
    try {
      // sin bloquear (una tubería colgaría la lectura) y solo un archivo común (un dispositivo no termina nunca)
      const archivo = await open(this.ruta, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await archivo.stat();
        if (!info.isFile()) throw falla("NO_ES_UN_ARCHIVO");
        const marca = `${info.mtimeMs}:${info.size}:${info.ino}`;
        if (this.leido?.marca !== marca) {
          const todo = await leerHasta(archivo, MAX_BYTES_DE_LA_LISTA);
          if (todo === undefined) throw falla("DEMASIADO_GRANDE");
          const texto = todo.toString("utf8");
          // sin salto al final puede estar a medio escribir: faltarían casillas y se rechazarían en firme
          if (texto !== "" && !texto.endsWith("\n")) throw falla("INCOMPLETA");
          const lineas = texto.split("\n").map((l) => l.trim().toLowerCase());
          this.leido = { marca, direcciones: new Set(lineas.filter((l) => l !== "" && !l.startsWith("#"))) };
        }
      } finally {
        await archivo.close();
      }
    } catch (error) {
      throw new ListaDeAliasNoDisponible(`no se puede leer la lista de alias: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    if (this.leido.direcciones.size === 0) throw new ListaDeAliasNoDisponible("la lista de alias está vacía");
    return this.leido.direcciones;
  }
}

const falla = (code: string): Error => Object.assign(new Error(code), { code });
