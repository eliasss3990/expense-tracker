import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abrirBase } from "../../src/buzon/base.js";
import { Buzon } from "../../src/buzon/buzon.js";
import { ColaDeCorreos } from "../../src/cola/colaDeCorreos.js";
import type { Veredicto } from "../../src/correo/firma.js";
import { memoriaEnDisco, memoriaVolatil, type Memoria } from "../../src/procesador/memoria.js";
import { comoAviso, MAX_INTENTOS_POR_CORREO, PLAZO_DEL_DNS_MS, PLAZO_DEL_ENTORNO_MS, Procesador, type Dependencias, type Interpretacion, type Retenido } from "../../src/procesador/procesador.js";

const VALIDA: Veredicto = { estado: "valida", remitente: "banco@ejemplo.example", dominio: "ejemplo.example", huella: "h" };
const BASE = { estado: "cargada", importe: 5000, moneda: "PYG", fecha: new Date("2026-03-10"), contraparte: "Tienda", detalle: "" } as const;
const MINUTO = 60_000;
const listo = (n: string, decision: Extract<Interpretacion, { tipo: "listo" }>["decision"] = { tipo: "gasto", motivos: [] }, usoIa = true): Interpretacion => ({
  tipo: "listo",
  decision,
  usoIa,
  guardar: { fuente: "banco@ejemplo.example", numero: n, huella: `h-${n}`, aviso: BASE, tipo: "compra", direccion: "sale", categoria: null, motivos: [] },
});

describe("Procesador", () => {
  let carpeta: string;
  let cola: ColaDeCorreos;
  let db: ReturnType<typeof abrirBase>;
  let buzon: Buzon;
  let ahora: number;
  let eventos: string[];
  let retenidos: Retenido[];
  let veredicto: (texto: string) => Veredicto;
  let interpretar: (texto: string) => Interpretacion;
  let memoria: Memoria;
  let deps: Dependencias;
  let proc: Procesador;
  let orden = 0;

  const armar = () => {
    deps = {
      cola,
      buzon,
      memoria,
      remitenteDe: () => "banco@ejemplo.example",
      destinoDe: (para, remitente) => (para === "alias@x" ? { usuario: "u1", modoDeLaFuente: remitente === "banco@ejemplo.example" ? "automatico" : undefined } : undefined),
      verificar: async (c) => veredicto(c.toString()),
      interpretar: async (c) => interpretar(c.contenido.toString()),
      retener: async (r) => {
        retenidos.push(r);
      },
      avisar: (evento) => {
        eventos.push(evento);
      },
      ahora: () => ahora,
    };
    proc = new Procesador(deps);
  };

  beforeEach(async () => {
    carpeta = mkdtempSync(join(tmpdir(), "proc-"));
    cola = new ColaDeCorreos(join(carpeta, "cola"), { maxCorreos: 100, maxBytes: 1_000_000, maxBytesPorCorreo: 10_000 });
    await cola.preparar();
    db = abrirBase(join(carpeta, "base.db"));
    buzon = new Buzon(db);
    ahora = 1_000_000;
    eventos = [];
    retenidos = [];
    veredicto = () => VALIDA;
    interpretar = (texto) => listo(texto);
    memoria = memoriaVolatil();
    armar();
  });
  afterEach(() => {
    db.close();
    rmSync(carpeta, { recursive: true, force: true });
  });

  // la cola ordena por llegada: cada correo llega un poco después del anterior
  const llegar = (texto: string, para = "alias@x") => cola.guardar({ de: "a@b", para, ip: "1.1.1.1", recibido: ahora + ++orden }, Buffer.from(texto));
  const pendientes = async () => (await cola.listar()).length;
  const guardados = () => buzon.entregar("u1", 0).movimientos;
  const cuantos = (evento: string) => eventos.filter((e) => e === evento).length;

  it("guarda lo decidido y recién entonces borra el correo", async () => {
    await llegar("A-1");
    expect(await proc.vuelta()).toEqual(["guardado"]);
    expect(guardados()).toMatchObject([{ decision: "gasto", operacion: "A-1", verificado: true }]);
    expect(await pendientes()).toBe(0);
  });

  it("un correo ya guardado que vuelve a la cola se descarta sin duplicar", async () => {
    await llegar("A-1");
    await proc.vuelta();
    await llegar("A-1");
    expect(await proc.vuelta()).toEqual(["guardado"]);
    expect(guardados()).toHaveLength(1);
    expect(await pendientes()).toBe(0);
  });

  it.each([
    ["sospechoso", "retenido"],
    ["descartado", "descartado"],
  ] as const)("un correo %s se retiene con su id, sin movimiento, y sale de la cola", async (tipo, resultado) => {
    interpretar = () => listo("x", { tipo, motivos: ["firma_no_valida"] }, false);
    await llegar("x");
    const [id] = await cola.listar();
    expect(await proc.vuelta()).toEqual([resultado]);
    expect(retenidos).toMatchObject([{ id, usuario: "u1", tipo, motivos: ["firma_no_valida"] }]);
    expect(guardados()).toEqual([]);
    expect(await pendientes()).toBe(0);
  });

  it("si no se puede retener, el correo no se pierde", async () => {
    interpretar = () => listo("x", { tipo: "sospechoso", motivos: [] }, false);
    deps.retener = () => Promise.reject(new Error("raro"));
    await llegar("x");
    expect(await proc.vuelta()).toEqual(["reintentar_luego"]);
    expect(await pendientes()).toBe(1);
  });

  it("sin firma, el mismo correo entregado dos veces no se duplica", async () => {
    veredicto = () => ({ estado: "sospechosa", motivo: "sin firma" });
    interpretar = () => listo("X-1", { tipo: "candidato", motivos: ["fuente_desconocida", "sin_verificar"] });
    // el número de operación viene del contenido; acá la huella la arma el procesador
    deps.interpretar = async (c) => ({ ...listo("X-1", { tipo: "candidato", motivos: [] }), guardar: { ...(listo("X-1") as Extract<Interpretacion, { tipo: "listo" }>).guardar, huella: c.huella, numero: null } });
    await llegar("mismo");
    await llegar("mismo");
    await llegar("otro");
    await proc.vuelta();
    expect(guardados()).toHaveLength(2);
  });

  describe("errores del entorno", () => {
    const fallar = (error: object) => {
      buzon.guardar = () => {
        throw Object.assign(new Error("fallo"), error);
      };
    };

    it.each([{ code: "ENOSPC" }, { code: "EIO" }, { code: "ERR_SQLITE_ERROR", errcode: 13 }, { code: "ERR_SQLITE_ERROR", errcode: 5 }])("%o al guardar: se espera, no se gastan intentos y nada se aparta", async (error) => {
      await llegar("A-1");
      await llegar("A-2");
      const guardar = buzon.guardar.bind(buzon);
      fallar(error);
      for (let i = 0; i < MAX_INTENTOS_POR_CORREO + 2; i++) {
        expect(await proc.vuelta()).toEqual(["esperar_entorno", "esperar_entorno"]);
        // sin esperar lo que corresponde, no se insiste
        expect(await proc.vuelta()).toEqual([]);
        ahora += 2 * MINUTO;
      }
      expect(await pendientes()).toBe(2);
      expect(cuantos("correo_fallido")).toBe(0);
      buzon.guardar = guardar;
      expect(await proc.vuelta()).toEqual(["guardado", "guardado"]);
    });

    it("un error de datos de la base sí es del correo", async () => {
      await llegar("A-1");
      fallar({ code: "ERR_SQLITE_ERROR", errcode: 19 });
      expect(await proc.vuelta()).toEqual(["reintentar_luego"]);
      expect(cuantos("correo_fallido")).toBe(1);
    });

    it("un correo que rompe la base no frena a los demás, y a las 24 horas se le cuenta", async () => {
      await llegar("malo");
      await llegar("A-2");
      const guardar = buzon.guardar.bind(buzon);
      buzon.guardar = (usuario, aviso) => {
        if (aviso.numero === "malo") throw Object.assign(new Error("x"), { code: "EIO" });
        return guardar(usuario, aviso);
      };
      expect(await proc.vuelta()).toEqual(["esperar_entorno", "guardado"]);
      ahora += PLAZO_DEL_ENTORNO_MS + MINUTO;
      expect(await proc.vuelta()).toEqual(["reintentar_luego"]);
      expect(cuantos("correo_fallido")).toBe(1);
    });

    it("si no se puede anotar el estado, el resultado del correo no cambia", async () => {
      await llegar("A-1");
      await llegar("A-2");
      const rota: Memoria = { cargar: () => memoriaVolatil().cargar(), guardar: () => Promise.reject(new Error("x")) as never };
      rota.guardar = () => {
        throw Object.assign(new Error("disco"), { code: "ENOSPC" });
      };
      proc = new Procesador({ ...deps, memoria: rota });
      expect(await proc.vuelta()).toEqual(["guardado", "guardado"]);
      expect(cuantos("estado_sin_guardar")).toBeGreaterThan(0);
      expect(cuantos("error_en_la_pasada")).toBe(0);
    });

    it("si apartar falla, la pasada sigue con los demás y el contador se conserva", async () => {
      interpretar = (t) => (t === "malo" ? { tipo: "del_contenido", codigo: "resultado_invalido" } : listo(t));
      await llegar("malo");
      await llegar("bueno");
      const apartar = cola.apartar.bind(cola);
      cola.apartar = () => Promise.reject(new Error("no se puede mover"));
      for (let i = 0; i < MAX_INTENTOS_POR_CORREO + 1; i++) {
        await proc.vuelta();
        ahora += 10 * MINUTO;
      }
      expect(guardados()).toHaveLength(1);
      expect(cuantos("error_en_la_pasada")).toBeGreaterThan(0);
      cola.apartar = apartar;
      await proc.vuelta();
      expect(await pendientes()).toBe(0);
    });

    it("un correo que ya no está en la cola no cuenta ni deja rastro", async () => {
      await llegar("A-1");
      const [id] = await cola.listar();
      const leer = cola.leer.bind(cola);
      cola.leer = () => Promise.reject(Object.assign(new Error("no existe"), { code: "ENOENT" }));
      expect(await proc.vuelta()).toEqual(["ausente"]);
      expect(cuantos("correo_fallido")).toBe(0);
      cola.leer = leer;
      expect(JSON.stringify(memoria.cargar().intentos)).not.toContain(id as string);
    });
  });

  describe("DNS", () => {
    it("un correo cuyo DNS no responde no frena a los demás ni gasta intentos", async () => {
      veredicto = (t) => (t === "roto" ? { estado: "reintentar", motivo: "dns" } : VALIDA);
      await llegar("roto");
      await llegar("A-2");
      expect(await proc.vuelta()).toEqual(["esperar_dns", "guardado"]);
      expect(await proc.vuelta()).toEqual([]);
      expect(cuantos("correo_fallido")).toBe(0);
      ahora += 2 * MINUTO;
      expect(await proc.vuelta()).toEqual(["esperar_dns"]);
    });

    it("pasado el plazo se trata como firma que no se pudo comprobar, nunca como válida", async () => {
      veredicto = () => ({ estado: "reintentar", motivo: "dns" });
      interpretar = (t) => listo(t, { tipo: "candidato", motivos: ["fuente_desconocida", "sin_verificar"] });
      deps.interpretar = async (c) => {
        expect(c.veredicto.estado).toBe(ahora - 1_000_000 >= PLAZO_DEL_DNS_MS ? "sospechosa" : "reintentar");
        return interpretar(c.contenido.toString());
      };
      await llegar("A-1");
      expect(await proc.vuelta()).toEqual(["esperar_dns"]);
      ahora += PLAZO_DEL_DNS_MS;
      expect(await proc.vuelta()).toEqual(["guardado"]);
      expect(guardados()).toMatchObject([{ verificado: false }]);
    });
  });

  it("una firma que no cierra no hace perder de qué fuente decía ser", async () => {
    veredicto = () => ({ estado: "sospechosa", motivo: "no cierra" });
    let visto: unknown;
    deps.interpretar = async (c) => {
      visto = c.fuente;
      return listo("x", { tipo: "sospechoso", motivos: ["firma_no_valida"] }, false);
    };
    await llegar("x");
    expect(await proc.vuelta()).toEqual(["retenido"]);
    expect(visto).toBe("automatico");
  });

  it("un correo con un código de seguridad queda en «descartados» sin su contenido, no se guarda como movimiento, y no prueba que la IA ande", async () => {
    interpretar = () => ({ tipo: "secreto", sinContenido: Buffer.from("From: a@b\r\nSubject: Código\r\n\r\n(se omitió)") });
    await llegar("Su código es 483920");
    expect(await proc.vuelta()).toEqual(["descartado"]);
    expect(await pendientes()).toBe(0);
    expect(retenidos).toMatchObject([{ tipo: "descartado", motivos: ["codigo_de_seguridad"] }]);
    expect(retenidos[0]?.contenido.toString()).not.toContain("483920");
    expect(guardados()).toEqual([]);
    expect(eventos).toContain("correo_con_codigo_descartado");
  });

  it("si no se puede dejar el rastro, el correo sigue en la cola: no se pierde sin que se vea", async () => {
    interpretar = () => ({ tipo: "secreto", sinContenido: Buffer.from("x") });
    deps.retener = () => Promise.reject(new Error("raro"));
    await llegar("Su código es 483920");
    expect(await proc.vuelta()).toEqual(["reintentar_luego"]);
    expect(await pendientes()).toBe(1);
  });

  it("los errores del servidor que dicen su motivo lo muestran en el aviso, sin texto del correo", async () => {
    interpretar = () => {
      throw Object.assign(new Error("analizador no disponible (no_arranco)"), { delEntorno: true });
    };
    const avisos: unknown[] = [];
    deps.avisar = (evento, datos) => void avisos.push([evento, datos]);
    await llegar("A-1");
    await proc.vuelta();
    expect(avisos).toContainEqual(["entorno_con_problemas", expect.objectContaining({ motivo: "analizador no disponible (no_arranco)" })]);
  });

  it("un alias que ya no existe aparta el correo en vez de perderlo", async () => {
    await llegar("A-1", "otro@x");
    expect(await proc.vuelta()).toEqual(["apartado"]);
    expect(await pendientes()).toBe(0);
  });

  describe("la IA", () => {
    it("caída: espera 1, 5, 15 y 60 minutos, y no pierde nada", async () => {
      interpretar = () => ({ tipo: "ia_caida" });
      await llegar("A-1");
      for (const espera of [1, 5, 15, 60]) {
        expect(await proc.vuelta()).toEqual(["esperar_ia"]);
        expect(await proc.vuelta()).toEqual([]);
        ahora += espera * MINUTO;
      }
      expect(await pendientes()).toBe(1);
      interpretar = (t) => listo(t);
      expect(await proc.vuelta()).toEqual(["guardado"]);
    });

    it("a las 24 horas se detiene y avisa; un correo nuevo o «reintentar» la despiertan", async () => {
      interpretar = () => ({ tipo: "ia_caida" });
      await llegar("A-1");
      for (let hora = 0; hora <= 25 && !proc.iaDetenida; hora++) {
        await proc.vuelta();
        ahora += 61 * MINUTO;
      }
      expect(proc.iaDetenida).toBe(true);
      expect(eventos).toContain("ia_detenida");
      expect(await proc.vuelta()).toEqual([]);
      interpretar = (t) => listo(t);
      proc.despertar();
      expect(await proc.vuelta()).toEqual(["guardado"]);
    });

    it("un correo nuevo durante una pasada con la IA caída se prueba sin esperar", async () => {
      let llamadas = 0;
      deps.interpretar = async (c) => {
        llamadas += 1;
        if (llamadas === 1) {
          // mientras falla el primero, entra otro y alguien toca «reintentar»
          await llegar("A-2");
          proc.despertar();
          return { tipo: "ia_caida" };
        }
        return listo(c.contenido.toString());
      };
      await llegar("A-1");
      expect(await proc.vuelta()).toEqual(["esperar_ia", "guardado", "guardado"]);
      expect(await pendientes()).toBe(0);
    });

    it("sin cupo se espera una hora sin contar como caída", async () => {
      interpretar = () => ({ tipo: "sin_cupo" });
      await llegar("A-1");
      expect(await proc.vuelta()).toEqual(["esperar_cupo"]);
      ahora += 59 * MINUTO;
      expect(await proc.vuelta()).toEqual([]);
      interpretar = (t) => listo(t);
      ahora += 2 * MINUTO;
      expect(await proc.vuelta()).toEqual(["guardado"]);
    });

    it("un correo que rompe la IA no frena a los demás y termina apartado", async () => {
      interpretar = (t) => (t.startsWith("veneno") ? { tipo: "ia_caida" } : listo(t));
      await llegar("veneno");
      await llegar("A-2");
      expect(await proc.vuelta()).toEqual(["esperar_ia", "guardado", "reintentar_luego"]);
      expect(await pendientes()).toBe(1);
      // solo, no se puede saber si es él o la caída: espera. Con correos nuevos pasando, se lo cuenta
      await proc.vuelta();
      expect(cuantos("correo_apartado")).toBe(0);
      for (let n = 0; n < 10 && (await pendientes()) > 0; n++) {
        await llegar(`B-${n}`);
        ahora += 61 * MINUTO;
        await proc.vuelta();
      }
      expect(await pendientes()).toBe(0);
      expect(guardados()).toHaveLength(1 + 4);
      expect(cuantos("correo_fallido")).toBe(MAX_INTENTOS_POR_CORREO);
    });

    it("si la IA está caída de verdad, nadie se aparta por culpa de la caída", async () => {
      interpretar = () => ({ tipo: "ia_caida" });
      for (const n of ["A-1", "A-2", "A-3"]) await llegar(n);
      for (let vuelta = 0; vuelta < 20; vuelta++) {
        await proc.vuelta();
        ahora += 61 * MINUTO;
        if (proc.iaDetenida) proc.despertar();
      }
      expect(await pendientes()).toBe(3);
      interpretar = (t) => listo(t);
      expect(await proc.vuelta()).toEqual(["guardado", "guardado", "guardado"]);
    });

    it("un correo que se retiene sin consultar a la IA no prueba que ande", async () => {
      interpretar = (t) => (t === "recibo" ? { tipo: "ia_caida" } : listo(t, { tipo: "sospechoso", motivos: ["firma_no_valida"] }, false));
      await llegar("recibo");
      await llegar("falso");
      for (let i = 0; i < MAX_INTENTOS_POR_CORREO + 2; i++) {
        await llegar(`otro-${i}`);
        ahora += 61 * MINUTO;
        await proc.vuelta();
      }
      expect(cuantos("correo_fallido")).toBe(0);
      expect(cuantos("correo_apartado")).toBe(0);
      expect(await pendientes()).toBe(1);
    });
  });

  it("un correo que falla por su contenido se aparta a los 5 intentos, esperando entre uno y otro", async () => {
    interpretar = (t) => (t === "malo" ? { tipo: "del_contenido", codigo: "resultado_invalido" } : listo(t));
    await llegar("malo");
    await llegar("bueno");
    expect(await proc.vuelta()).toEqual(["reintentar_luego", "guardado"]);
    expect(await proc.vuelta()).toEqual([]);
    for (let i = 1; i < MAX_INTENTOS_POR_CORREO; i++) {
      ahora += 10 * MINUTO;
      await proc.vuelta();
    }
    expect(await pendientes()).toBe(0);
    expect(cuantos("correo_fallido")).toBe(MAX_INTENTOS_POR_CORREO);
  });

  it("un archivo ilegible se aparta sin frenar a los demás", async () => {
    await llegar("A-1");
    const [id] = await cola.listar();
    const original = cola.leer.bind(cola);
    cola.leer = async (i) => {
      if (i === id) throw Object.assign(new Error("x"), { name: "CorreoIlegible" });
      return original(i);
    };
    await llegar("A-2");
    expect(await proc.vuelta()).toEqual(["apartado", "guardado"]);
  });

  describe("reinicios", () => {
    it("los intentos y el reloj de las 24 horas sobreviven a un reinicio", async () => {
      memoria = memoriaEnDisco(join(carpeta, "estado.json"));
      armar();
      interpretar = (t) => (t === "malo" ? { tipo: "del_contenido", codigo: "x" } : listo(t));
      await llegar("malo");
      for (let i = 0; i < MAX_INTENTOS_POR_CORREO - 1; i++) {
        await proc.vuelta();
        ahora += 10 * MINUTO;
        armar();
      }
      expect(cuantos("correo_fallido")).toBe(MAX_INTENTOS_POR_CORREO - 1);
      await proc.vuelta();
      expect(await pendientes()).toBe(0);
    });

    it("un correo que mata el proceso no puede quedarse en bucle", async () => {
      memoria = memoriaEnDisco(join(carpeta, "estado.json"));
      armar();
      await llegar("mata");
      await llegar("A-2");
      for (let i = 0; i < MAX_INTENTOS_POR_CORREO + 1; i++) {
        const original = deps.interpretar;
        deps.interpretar = async (c) => {
          if (c.contenido.toString() === "mata") throw new Error("se cayó el proceso");
          return original(c);
        };
        // el proceso muere antes de anotar el fallo: queda solo la marca de «en curso»
        memoria.guardar({ ...memoria.cargar(), enCurso: (await cola.listar())[0] });
        ahora += 10 * MINUTO;
        armar();
        deps.interpretar = async (c) => (c.contenido.toString() === "mata" ? Promise.reject(new Error("raro")) : original(c));
        await proc.vuelta();
      }
      expect(await pendientes()).toBe(0);
      expect(guardados()).toHaveLength(1);
    });

    it("un archivo de estado dañado se aparta y no impide arrancar", async () => {
      const ruta = join(carpeta, "estado.json");
      writeFileSync(ruta, "{ esto no es json");
      memoria = memoriaEnDisco(ruta);
      armar();
      await llegar("A-1");
      expect(await proc.vuelta()).toEqual(["guardado"]);
      expect(existsSync(`${ruta}.corrupto`)).toBe(true);
    });

    it("un archivo de estado con otra forma vuelve a los valores iniciales campo por campo", () => {
      const ruta = join(carpeta, "estado.json");
      writeFileSync(ruta, JSON.stringify({ intentos: null, dns: { a: "x", b: 5 }, caida: 7, detenida: "si", esperarHasta: 9, interrumpidos: ["a", 3] }));
      expect(memoriaEnDisco(ruta).cargar()).toMatchObject({ intentos: {}, dns: { b: 5 }, caida: undefined, detenida: false, esperarHasta: 9, interrumpidos: ["a"] });
    });

    it("un error al leer el estado que no es «no existe» no se toma por estado vacío", () => {
      // una carpeta en vez de archivo: leerlo da EISDIR
      expect(() => memoriaEnDisco(carpeta).cargar()).toThrow(/EISDIR/);
    });

    it("un apagado ordenado no le cuenta nada a nadie; una muerte, sí, y se conserva aunque haya otro reinicio", async () => {
      memoria = memoriaEnDisco(join(carpeta, "estado.json"));
      armar();
      await llegar("A-1");
      let frenar: (() => void) | undefined;
      deps.interpretar = async (c) => {
        await new Promise<void>((r) => (frenar = r));
        return listo(c.contenido.toString());
      };
      const pasada = proc.vuelta();
      await vi.waitFor(() => expect(frenar).toBeDefined());
      frenar?.();
      await proc.detener();
      await pasada;
      armar();
      expect(memoria.cargar().interrumpidos).toEqual([]);

      // ahora muere de verdad: queda «en curso» y dos reinicios seguidos no lo pierden
      const [id] = (await llegar("A-2"), await cola.listar());
      memoria.guardar({ ...memoria.cargar(), enCurso: id });
      armar();
      armar();
      expect(memoria.cargar().interrumpidos).toEqual([id]);
      await proc.vuelta();
      expect(cuantos("correo_fallido")).toBe(1);
    });

    it("el quinto intento por muerte aparta el correo sin volver a procesarlo", async () => {
      memoria = memoriaEnDisco(join(carpeta, "estado.json"));
      armar();
      await llegar("A-1");
      const [id] = await cola.listar();
      memoria.guardar({ ...memoria.cargar(), intentos: { [id as string]: { n: MAX_INTENTOS_POR_CORREO - 1, noAntes: 0 } }, interrumpidos: [id as string] });
      armar();
      expect(await proc.vuelta()).toEqual(["apartado"]);
      expect(cuantos("error_en_la_pasada")).toBe(0);
      expect(JSON.stringify(memoria.cargar().intentos)).not.toContain(id as string);
    });
  });

  it("que falle listar la cola o anotar el estado no hace rechazar la pasada", async () => {
    cola.listar = () => Promise.reject(new Error("EIO"));
    await expect(proc.vuelta()).resolves.toEqual([]);
    expect(cuantos("error_en_la_pasada")).toBe(1);
  });

  it("ni siquiera un aviso que falla hace rechazar la pasada, y no deja repeticiones de más", async () => {
    cola.listar = () => Promise.reject(new Error("EIO"));
    deps.avisar = () => {
      throw new Error("el log también falla");
    };
    proc.despertar();
    await expect(proc.vuelta()).resolves.toEqual([]);
    cola.listar = ColaDeCorreos.prototype.listar.bind(cola);
    await llegar("A-1");
    expect(await proc.vuelta()).toEqual(["guardado"]);
  });

  it("dos pasadas a la vez no interpretan dos veces el mismo correo", async () => {
    let llamadas = 0;
    deps.interpretar = async (c) => {
      llamadas += 1;
      await new Promise((r) => setTimeout(r, 20));
      return listo(c.contenido.toString());
    };
    await llegar("A-1");
    const [a, b] = await Promise.all([proc.vuelta(), proc.vuelta()]);
    expect(llamadas).toBe(1);
    expect(a).toEqual(b);
  });

  it("un correo que llega durante una pasada se atiende en esa misma tanda", async () => {
    let llegoElSegundo: Promise<unknown> | undefined;
    deps.interpretar = async (c) => {
      // mientras se interpreta el primero entra otro
      llegoElSegundo ??= llegar("A-2").then(() => proc.despertar());
      await llegoElSegundo;
      return listo(c.contenido.toString());
    };
    await llegar("A-1");
    await proc.vuelta();
    expect(await pendientes()).toBe(0);
    expect(guardados()).toHaveLength(2);
  });
});

describe("comoAviso", () => {
  it.each([
    [{ tipo: "gasto", motivos: [] }, "gasto", true],
    [{ tipo: "candidato", motivos: ["sin_numero"] }, "candidato", false],
    [{ tipo: "no_contado", motivos: ["entra"] }, "no_contado", false],
    [{ tipo: "anulacion", motivos: [] }, "no_contado", true],
    [{ tipo: "anulacion", motivos: ["sin_numero"] }, "no_contado", false],
  ] as const)("%o", (decision, resolucion, confiable) => {
    expect(comoAviso(decision, BASE)).toMatchObject({ resolucion, confiable });
  });
});
