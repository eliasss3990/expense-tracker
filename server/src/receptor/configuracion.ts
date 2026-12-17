export interface ConfiguracionDelReceptor {
  readonly puerto: number;
  readonly carpetaDeCola: string;
  readonly archivoDeAlias: string;
  readonly nombre: string;
  /** `false` solo para desarrollar: acepta correo de cualquier dirección. */
  readonly soloGoogle: boolean;
  readonly certificado?: { readonly key: string; readonly cert: string };
}

export function leerConfiguracionDelReceptor(entorno: Readonly<Record<string, string | undefined>>): ConfiguracionDelReceptor {
  const obligatoria = (nombre: string): string => {
    const valor = (entorno[nombre] ?? "").trim();
    if (valor === "") throw new Error(`falta ${nombre}`);
    return valor;
  };
  const textoDelPuerto = (entorno["SMTP_PORT"] ?? "").trim() || "2525";
  const puerto = /^\d+$/.test(textoDelPuerto) ? Number(textoDelPuerto) : 0;
  if (puerto < 1 || puerto > 65535) throw new Error("SMTP_PORT tiene que ser un número entre 1 y 65535");

  const key = (entorno["TLS_KEY_FILE"] ?? "").trim();
  const cert = (entorno["TLS_CERT_FILE"] ?? "").trim();
  // con uno solo se arrancaría sin cifrado creyendo que lo hay
  if ((key === "") !== (cert === "")) throw new Error("TLS_KEY_FILE y TLS_CERT_FILE van juntos");

  const origen = (entorno["SMTP_ORIGEN"] ?? "").trim() || "google";
  // un valor mal escrito no puede abrir la puerta
  if (origen !== "google" && origen !== "cualquiera") throw new Error("SMTP_ORIGEN tiene que ser google o cualquiera");

  return {
    soloGoogle: origen === "google",
    puerto,
    carpetaDeCola: obligatoria("COLA_DIR"),
    archivoDeAlias: obligatoria("ALIAS_FILE"),
    nombre: obligatoria("SMTP_NOMBRE"),
    ...(key !== "" && { certificado: { key, cert } }),
  };
}
