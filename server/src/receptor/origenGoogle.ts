import { resolveTxt } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type ResolverTxt = (nombre: string) => Promise<string[][]>;

/** No se pudieron conocer los rangos: no se sabe si la dirección es de Google. */
export class OrigenNoDisponible extends Error {
  override name = "OrigenNoDisponible";
}

const REGISTRO = "_spf.google.com";
const MAX_CONSULTAS = 10;
const VIGENCIA_MS = 60 * 60_000;
const REINTENTO_MS = 60_000;
/** Un rango más amplio que esto no es creíble: un registro envenenado abriría la puerta a cualquiera. */
const PREFIJO_MINIMO = { 4: 8, 6: 32 } as const;
/** Ahí viven las IPv4 escritas como IPv6: un rango así abriría direcciones IPv4. */
const RESERVADO_V6 = new BlockList();
RESERVADO_V6.addSubnet("::", 8, "ipv6");
/**
 * Google reenvía parte del correo desde estos rangos («unverified forwarding») y los deja fuera del SPF a
 * propósito. Fuente: https://support.google.com/a/answer/60764. La firma del banco se verifica aparte.
 */
const REENVIO_NO_VERIFICADO = [
  ["108.177.16.0", 23, "ipv4"],
  ["142.250.220.0", 23, "ipv4"],
  ["2600:1901:101::", 48, "ipv6"],
] as const;

/**
 * Direcciones desde las que Google envía correo, según su registro SPF. Se renuevan cada hora; si la
 * renovación falla se siguen usando las últimas conocidas.
 */
export class OrigenGoogle {
  private rangos: BlockList | undefined;
  private vence = Number.NEGATIVE_INFINITY;
  private cargando: Promise<void> | undefined;

  constructor(
    private readonly resolver: ResolverTxt = resolveTxt,
    // reloj que no retrocede: un ajuste de hora no puede frenar las renovaciones
    private readonly ahora: () => number = () => performance.now(),
    private readonly registrar: (mensaje: string) => void = () => {},
  ) {}

  /** La respuesta sin esperar nada; `undefined` si todavía no se conocen los rangos. */
  conocido(ip: string): boolean | undefined {
    if (this.ahora() >= this.vence) void this.renovar();
    const version = isIP(ip);
    return this.rangos && (version !== 0 && this.rangos.check(ip, version === 4 ? "ipv4" : "ipv6"));
  }

  async permite(ip: string): Promise<boolean> {
    const version = isIP(ip);
    if (version === 0) return false;
    if (this.ahora() >= this.vence) {
      const renovacion = this.renovar();
      // con una lista ya conocida no se espera: un DNS lento no puede frenar el correo
      if (!this.rangos) await renovacion;
    }
    if (!this.rangos) throw new OrigenNoDisponible("no se conocen los rangos de Google");
    return this.rangos.check(ip, version === 4 ? "ipv4" : "ipv6");
  }

  private renovar(): Promise<void> {
    this.cargando ??= this.leer()
      .then((rangos) => {
        this.rangos = rangos;
        this.vence = this.ahora() + VIGENCIA_MS;
      })
      .catch((error: unknown) => {
        this.vence = this.ahora() + REINTENTO_MS;
        this.registrar(`rangos de Google: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => (this.cargando = undefined));
    return this.cargando;
  }

  private async leer(): Promise<BlockList> {
    const rangos = new BlockList();
    let cuantos = 0;
    const pendientes = [REGISTRO];
    const vistos = new Set<string>();
    while (pendientes.length > 0) {
      const nombre = pendientes.shift()!;
      if (vistos.has(nombre)) continue;
      if (vistos.add(nombre).size > MAX_CONSULTAS) throw new Error("demasiados registros encadenados");
      const registro = (await this.resolver(nombre)).map((partes) => partes.join("")).find((t) => t.startsWith("v=spf1 "));
      if (registro === undefined) throw new Error(`sin registro SPF en ${nombre}`);
      for (const termino of registro.split(/\s+/)) {
        const incluido = /^(?:include:|redirect=)([a-z0-9._-]+)$/i.exec(termino)?.[1];
        // solo registros de Google: nada lleva a otro dominio
        if (incluido !== undefined) {
          if (/(^|\.)google\.com$/i.test(incluido)) pendientes.push(incluido);
          else this.registrar(`rangos de Google: no se sigue ${incluido.slice(0, 80)}`);
        }
        const rango = /^\+?ip([46]):([0-9a-f.:]+)(?:\/(\d{1,3}))?$/i.exec(termino);
        if (!rango) continue;
        const version = rango[1] === "4" ? 4 : 6;
        const prefijo = rango[3] === undefined ? (version === 4 ? 32 : 128) : Number(rango[3]);
        if (isIP(rango[2]!) !== version || prefijo > (version === 4 ? 32 : 128) || prefijo < PREFIJO_MINIMO[version] || (version === 6 && RESERVADO_V6.check(rango[2]!, "ipv6"))) {
          throw new Error(`rango inválido: ${termino.slice(0, 80)}`);
        }
        rangos.addSubnet(rango[2]!, prefijo, version === 4 ? "ipv4" : "ipv6");
        cuantos++;
      }
    }
    if (cuantos === 0) throw new Error("el registro no trae rangos");
    for (const [red, prefijo, familia] of REENVIO_NO_VERIFICADO) rangos.addSubnet(red, prefijo, familia);
    return rangos;
  }
}
