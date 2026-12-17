import { describe, expect, it } from "vitest";
import { OrigenGoogle, OrigenNoDisponible, type ResolverTxt } from "../../src/receptor/origenGoogle.js";

const PLANO = "v=spf1 ip4:74.125.0.0/16 ip4:209.85.128.0/17 ip6:2001:4860:4864::/56 ~all";
const de = (registros: Record<string, string>): ResolverTxt => async (nombre) => {
  const texto = registros[nombre];
  if (texto === undefined) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  // el DNS parte los textos largos en trozos
  return [["otra-cosa=1"], [texto.slice(0, 20), texto.slice(20)]];
};

describe("OrigenGoogle", () => {
  it.each(["209.85.220.41", "74.125.0.1", "2001:4860:4864::1", "::ffff:209.85.220.41"])("reconoce %s", async (ip) => {
    expect(await new OrigenGoogle(de({ "_spf.google.com": PLANO })).permite(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "209.85.127.255", "127.0.0.1", "::1", "2001:4860:4865::1", "::ffff:8.8.8.8", "", "no-es-ip", "209.85.220.41.atacante"])(
    "no reconoce %j",
    async (ip) => {
      expect(await new OrigenGoogle(de({ "_spf.google.com": PLANO })).permite(ip)).toBe(false);
    },
  );

  it("sigue los registros encadenados de Google, sin dar vueltas, y no los de otro dominio", async () => {
    const origen = new OrigenGoogle(
      de({
        "_spf.google.com": "v=spf1 include:_netblocks.google.com include:spf.atacante.test include:google.com.atacante.test ~all",
        "_netblocks.google.com": "v=spf1 redirect=_spf.google.com ip4:209.85.128.0/17",
        "spf.atacante.test": "v=spf1 ip4:8.8.8.0/24",
        "google.com.atacante.test": "v=spf1 ip4:8.8.4.0/24",
      }),
    );
    expect(await origen.permite("209.85.220.41")).toBe(true);
    expect(await origen.permite("8.8.8.8")).toBe(false);
    expect(await origen.permite("8.8.4.4")).toBe(false);
  });

  it.each([
    ["todo internet", "v=spf1 ip4:0.0.0.0/0"],
    ["un rango enorme", "v=spf1 ip4:128.0.0.0/1"],
    ["un rango IPv6 que abarca las IPv4", "v=spf1 ip6:::ffff:0:0/96"],
    ["lo mismo escrito largo", "v=spf1 ip6:0:0:0:0:0:ffff:0:0/96"],
    ["un prefijo IPv6 corto", "v=spf1 ip6:2001:4860::/24"],
    ["todo IPv6", "v=spf1 ip6:::/0"],
    ["un prefijo imposible", "v=spf1 ip4:209.85.0.0/99"],
    ["una familia cambiada", "v=spf1 ip4:2001:4860::/32"],
    ["ningún rango", "v=spf1 ~all"],
    ["otra cosa", "v=DMARC1; p=none"],
  ])("no da por bueno un registro con %s", async (_caso, registro) => {
    const avisos: string[] = [];
    const origen = new OrigenGoogle(de({ "_spf.google.com": registro }), Date.now, (m) => avisos.push(m));
    await expect(origen.permite("8.8.8.8")).rejects.toThrow(OrigenNoDisponible);
    expect(avisos).toHaveLength(1);
  });

  it("corta una cadena de registros sin fin", async () => {
    let consultas = 0;
    const resolver: ResolverTxt = async () => [[`v=spf1 ip4:209.85.128.0/17 include:n${++consultas}.google.com`]];
    await expect(new OrigenGoogle(resolver).permite("8.8.8.8")).rejects.toThrow(OrigenNoDisponible);
    expect(consultas).toBeLessThanOrEqual(10);
  });

  it("consulta una sola vez aunque pregunten muchos a la vez, y no vuelve hasta que venza", async () => {
    let consultas = 0;
    let reloj = 1000;
    const base = de({ "_spf.google.com": PLANO });
    const origen = new OrigenGoogle(
      async (n) => (consultas++, base(n)),
      () => reloj,
    );
    await Promise.all(Array.from({ length: 20 }, () => origen.permite("8.8.8.8")));
    expect(consultas).toBe(1);
    reloj += 59 * 60_000;
    await origen.permite("8.8.8.8");
    expect(consultas).toBe(1);
    reloj += 2 * 60_000;
    await origen.permite("8.8.8.8");
    await new Promise((listo) => setImmediate(listo));
    expect(consultas).toBe(2);
  });

  it("si la renovación falla usa lo último conocido, y reintenta pasado un minuto", async () => {
    let falla = false;
    let consultas = 0;
    let reloj = 0;
    const base = de({ "_spf.google.com": PLANO });
    const origen = new OrigenGoogle(
      async (n) => {
        consultas++;
        if (falla) throw new Error("DNS caído");
        return base(n);
      },
      () => reloj,
    );
    await origen.permite("209.85.220.41");
    falla = true;
    reloj += 61 * 60_000;
    expect(await origen.permite("209.85.220.41")).toBe(true);
    await new Promise((listo) => setImmediate(listo));
    expect(await origen.permite("209.85.220.41")).toBe(true);
    expect(consultas).toBe(2);
    reloj += 61_000;
    await origen.permite("209.85.220.41");
    await new Promise((listo) => setImmediate(listo));
    expect(consultas).toBe(3);
  });

  it("sin haber podido consultar nunca, no dice que no: dice que no sabe", async () => {
    const origen = new OrigenGoogle(async () => {
      throw new Error("DNS caído");
    });
    await expect(origen.permite("209.85.220.41")).rejects.toThrow(OrigenNoDisponible);
  });

  it.each(["108.177.16.5", "108.177.17.200", "142.250.221.9", "2600:1901:101::1"])("reconoce el reenvío no verificado de Google: %s", async (ip) => {
    expect(await new OrigenGoogle(de({ "_spf.google.com": PLANO })).permite(ip)).toBe(true);
  });

  it("con una lista conocida no espera a un DNS que no responde", async () => {
    let reloj = 0;
    let colgado = false;
    const base = de({ "_spf.google.com": PLANO });
    const origen = new OrigenGoogle(
      (n) => (colgado ? new Promise(() => {}) : base(n)),
      () => reloj,
    );
    await origen.permite("209.85.220.41");
    colgado = true;
    reloj += 2 * 60 * 60_000;
    expect(await origen.permite("209.85.220.41")).toBe(true);
  }, 1000);

  it("avisa si el registro incluye algo que no se va a seguir", async () => {
    const avisos: string[] = [];
    await new OrigenGoogle(de({ "_spf.google.com": `${PLANO} include:_spf.googlemail.com` }), Date.now, (m) => avisos.push(m)).permite("8.8.8.8");
    expect(avisos.join()).toMatch(/no se sigue _spf\.googlemail\.com/);
  });

  it("responde al instante lo que ya sabe, y dice que no sabe antes de cargar", async () => {
    const origen = new OrigenGoogle(de({ "_spf.google.com": PLANO }));
    expect(origen.conocido("8.8.8.8")).toBeUndefined();
    await origen.permite("8.8.8.8");
    expect(origen.conocido("8.8.8.8")).toBe(false);
    expect(origen.conocido("209.85.220.41")).toBe(true);
    expect(origen.conocido("basura")).toBe(false);
  });
});
