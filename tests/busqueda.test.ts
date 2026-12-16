import { beforeAll, afterAll, describe, expect, it } from "vitest";
import type { Response } from "express";
import { leerBusqueda, LIMITE_MAXIMO, LIMITE_POR_DEFECTO } from "../src/utils/busqueda";
import { searchProducts } from "../src/services/inventory.service";
import { getProducts } from "../src/controllers/inventory.controller";
import type { AuthRequest } from "../src/middlewares/auth.middleware";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "../src/tenancy/contexto";
import { herramientaPorNombre } from "../src/agent/herramientas";
import { ORG_PRUEBAS } from "./setup";

/**
 * La búsqueda de productos filtra de verdad.
 *
 * ── El defecto que estas pruebas fijan para siempre ──────────────────────────
 *
 * La herramienta del agente llamaba a `/buscar` con `q` y `limit`; el
 * controlador leía `buscar` y `limite`. Como `String(undefined || "")` es
 * cadena vacía, la consulta no fallaba: buscaba el término vacío y devolvía las
 * primeras filas del catálogo. La herramienta contestaba siempre algo, así que
 * nadie vio nada raro.
 *
 * Y el servicio filtraba solo por `nombre`, aunque la herramienta se anuncia
 * como «Nombre, SKU o parte del nombre»: buscar por SKU no devolvía nada.
 *
 * Las dos cosas se comprueban aquí contra datos reales, no contra dobles.
 */

const ORG_OTRA = "org-busqueda-otra";

/** Marca improbable: si aparece donde no debe, es que el filtro no filtró. */
const MARCA = "ZQXJ";
const SKU_A = `SKU-${MARCA}-0001`;
const SKU_B = `SKU-${MARCA}-0002`;
const NOMBRE_A = `Taladro percutor ${MARCA} profesional`;
const NOMBRE_B = `Sierra circular ${MARCA} compacta`;
const SKU_AJENO = `SKU-${MARCA}-9999`;
const NOMBRE_AJENO = `Martillo ${MARCA} de la otra organización`;

async function limpiar() {
  for (const org of [ORG_PRUEBAS, ORG_OTRA]) {
    await conTenant(org, () =>
      prisma.producto.deleteMany({ where: { sku: { contains: MARCA } } }),
    );
  }
}

beforeAll(async () => {
  await sinTenantPorqueEsGlobal("crear la organización vecina de la prueba", () =>
    prisma.organizacion.upsert({
      where: { id: ORG_OTRA },
      update: {},
      create: { id: ORG_OTRA, nombre: "Vecina de búsqueda" },
    }),
  );
  await limpiar();

  await conTenant(ORG_PRUEBAS, async () => {
    await prisma.producto.create({
      data: { sku: SKU_A, nombre: NOMBRE_A, descripcion: "Con maletín", precio: 100, costo: 80 },
    });
    await prisma.producto.create({
      data: { sku: SKU_B, nombre: NOMBRE_B, descripcion: null, precio: 200, costo: 150 },
    });
  });

  await conTenant(ORG_OTRA, () =>
    prisma.producto.create({
      data: { sku: SKU_AJENO, nombre: NOMBRE_AJENO, precio: 300, costo: 200 },
    }),
  );
});

afterAll(async () => {
  await limpiar();
  await sinTenantPorqueEsGlobal("retirar la organización vecina", () =>
    prisma.organizacion.deleteMany({ where: { id: ORG_OTRA } }),
  );
});

// ── A. El parser ─────────────────────────────────────────────────────────────

describe("el parser acepta los dos vocabularios", () => {
  it("canónico: buscar + limite", () => {
    const b = leerBusqueda({ buscar: "taladro", limite: "10" });
    expect(b.buscar).toBe("taladro");
    expect(b.limite).toBe(10);
  });

  it("legado: q + limit", () => {
    const b = leerBusqueda({ q: "taladro", limit: "10" });
    expect(b.buscar).toBe("taladro");
    expect(b.limite).toBe(10);
  });

  it("los dos nombres con el MISMO valor se aceptan", () => {
    expect(leerBusqueda({ buscar: "taladro", q: "taladro" }).buscar).toBe("taladro");
    expect(leerBusqueda({ buscar: "x", limite: "7", limit: "7" }).limite).toBe(7);
  });

  it("los dos nombres con valores DISTINTOS → 400 ambiguo", () => {
    // Cualquier precedencia que se eligiera dejaría a la mitad de los clientes
    // buscando otra cosa sin enterarse.
    expect(() => leerBusqueda({ buscar: "taladro", q: "martillo" })).toThrow(/ambiguo/);
  });

  it("limite ambiguo también se rechaza", () => {
    expect(() => leerBusqueda({ buscar: "x", limite: "5", limit: "9" })).toThrow(/ambiguo/);
  });

  it("normaliza espacios interiores y de los bordes", () => {
    expect(leerBusqueda({ buscar: "  taladro   percutor  " }).buscar).toBe("taladro percutor");
  });
});

describe("sin término no se busca", () => {
  for (const [nombre, q] of [
    ["ausente", {}],
    ["vacío", { buscar: "" }],
    ["solo espacios", { buscar: "   " }],
    ["legado vacío", { q: "" }],
  ] as [string, Record<string, unknown>][]) {
    it(`${nombre} → 400 missing_required_param`, () => {
      expect(() => leerBusqueda(q)).toThrow(/missing_required_param/);
    });
  }

  it("el mensaje enseña la salida legítima: contar=1", () => {
    expect(() => leerBusqueda({})).toThrow(/contar=1/);
  });
});

describe("el modo contar es explícito", () => {
  it("contar=1 no exige término", () => {
    const b = leerBusqueda({ contar: "1" });
    expect(b.contar).toBe(true);
    expect(b.buscar).toBe("");
  });

  it("contar=true también", () => {
    expect(leerBusqueda({ contar: "true" }).contar).toBe(true);
  });

  it("sin contar, el valor es false", () => {
    expect(leerBusqueda({ buscar: "x" }).contar).toBe(false);
  });
});

describe("el límite se valida y se acota", () => {
  it("por defecto cuando no se pide", () => {
    expect(leerBusqueda({ buscar: "x" }).limite).toBe(LIMITE_POR_DEFECTO);
  });

  it("se recorta al máximo, no se rechaza", () => {
    // Pedir más de lo que hay es razonable; el tope lo pone el servidor.
    expect(leerBusqueda({ buscar: "x", limite: "9999" }).limite).toBe(LIMITE_MAXIMO);
  });

  for (const malo of ["0", "-3", "2.5", "abc", "1e3"]) {
    it(`rechaza limite="${malo}"`, () => {
      expect(() => leerBusqueda({ buscar: "x", limite: malo })).toThrow(/entero positivo/);
    });
  }

  it("pagina inválida se rechaza igual", () => {
    expect(() => leerBusqueda({ buscar: "x", pagina: "0" })).toThrow(/entero positivo/);
  });
});

describe("las claves desconocidas se ignoran", () => {
  it("un parámetro ajeno no rompe la búsqueda", () => {
    // Decisión contraria a la del cuerpo de la API interna, y a propósito: aquí
    // hay navegadores reales, y un `utm_source` no debe llevarse un 400.
    const b = leerBusqueda({ buscar: "taladro", utm_source: "correo" });
    expect(b.buscar).toBe("taladro");
  });

  it("pero un parámetro CONOCIDO con valor inválido sí se rechaza", () => {
    expect(() => leerBusqueda({ buscar: "x", limite: "-1" })).toThrow();
  });
});

// ── B. La búsqueda real ──────────────────────────────────────────────────────

const buscar = (texto: string, extra: Partial<Parameters<typeof searchProducts>[0]> = {}) =>
  conTenant(ORG_PRUEBAS, () =>
    searchProducts({ buscar: texto, pagina: 1, limite: 20, ...extra }),
  );

describe("busca por SKU, que antes no funcionaba en absoluto", () => {
  it("SKU exacto devuelve ESE producto, no las primeras filas", async () => {
    const r = await buscar(SKU_A);
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_A]);
  });

  it("fragmento de SKU devuelve solo las coincidencias", async () => {
    const r = await buscar(`${MARCA}-000`);
    expect(r.productos.map((p) => p.sku).sort()).toEqual([SKU_A, SKU_B].sort());
  });

  it("es insensible a mayúsculas", async () => {
    const r = await buscar(SKU_A.toLowerCase());
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_A]);
  });
});

describe("busca por nombre y por descripción", () => {
  it("nombre completo", async () => {
    const r = await buscar(NOMBRE_A);
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_A]);
  });

  it("fragmento de nombre", async () => {
    const r = await buscar("percutor");
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_A]);
  });

  it("fragmento en minúsculas", async () => {
    const r = await buscar("SIERRA CIRCULAR");
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_B]);
  });

  it("texto de la descripción", async () => {
    const r = await buscar("maletín");
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_A]);
  });
});

describe("sin coincidencia, colección vacía", () => {
  it("no lanza ni devuelve el catálogo", async () => {
    const r = await buscar("NOEXISTEESTEPRODUCTOJAMAS");
    expect(r.productos).toEqual([]);
    expect(r.total).toBe(0);
  });
});

describe("la salida no lleva el id interno del inquilino", () => {
  it("ningún producto devuelto incluye organizationId", async () => {
    const r = await buscar(MARCA);
    expect(r.productos.length).toBeGreaterThan(0);
    for (const p of r.productos) {
      expect(Object.keys(p)).not.toContain("organizationId");
    }
  });
});

describe("el aislamiento entre organizaciones se mantiene", () => {
  it("buscar desde una no encuentra el producto de la otra", async () => {
    const r = await buscar(MARCA);
    const skus = r.productos.map((p) => p.sku);
    expect(skus).toContain(SKU_A);
    expect(skus).not.toContain(SKU_AJENO);
  });

  it("ni siquiera buscando su SKU exacto", async () => {
    const r = await buscar(SKU_AJENO);
    expect(r.productos).toEqual([]);
  });

  it("la otra sí ve el suyo", async () => {
    const r = await conTenant(ORG_OTRA, () =>
      searchProducts({ buscar: SKU_AJENO, pagina: 1, limite: 20 }),
    );
    expect(r.productos.map((p) => p.sku)).toEqual([SKU_AJENO]);
  });
});

describe("el modo contar no filtra ni devuelve filas", () => {
  it("cuenta el catálogo de su organización y no trae productos", async () => {
    const r = await buscar("", { contar: true });
    expect(r.productos).toEqual([]);
    expect(r.total).toBeGreaterThanOrEqual(2);
  });

  it("el total es el de SU organización, no el global", async () => {
    const mia = (await buscar("", { contar: true })).total;
    const suya = (
      await conTenant(ORG_OTRA, () =>
        searchProducts({ buscar: "", pagina: 1, limite: 1, contar: true }),
      )
    ).total;
    // La vecina tiene exactamente un producto de esta prueba; si el conteo
    // cruzara organizaciones, los dos números serían iguales.
    expect(suya).toBe(1);
    expect(mia).not.toBe(suya);
  });
});

// ── El controlador, de punta a punta ─────────────────────────────────────────

function correr(query: Record<string, unknown>) {
  return new Promise<{ status: number; cuerpo: any; error: AppError | null }>((resolver) => {
    const capturado = { status: 200, cuerpo: null as any, error: null as AppError | null };
    const res = {
      status(n: number) {
        capturado.status = n;
        return this;
      },
      json(b: unknown) {
        capturado.cuerpo = b;
        resolver(capturado);
        return this;
      },
    } as unknown as Response;
    void getProducts({ query } as unknown as AuthRequest, res, (e?: unknown) => {
      capturado.error = (e as AppError) ?? null;
      resolver(capturado);
    });
  });
}

describe("el controlador aplica el contrato", () => {
  it("GET con buscar= devuelve solo las coincidencias", async () => {
    const r = await conTenant(ORG_PRUEBAS, () => correr({ buscar: SKU_A }));
    expect(r.error).toBeNull();
    expect(r.cuerpo.data.map((p: { sku: string }) => p.sku)).toEqual([SKU_A]);
  });

  it("GET con q= legado funciona igual", async () => {
    const r = await conTenant(ORG_PRUEBAS, () => correr({ q: SKU_A }));
    expect(r.cuerpo.data.map((p: { sku: string }) => p.sku)).toEqual([SKU_A]);
  });

  it("GET sin término → 400", async () => {
    const r = await conTenant(ORG_PRUEBAS, () => correr({}));
    expect(r.error?.statusCode).toBe(400);
  });

  it("GET con contar=1 devuelve total y ninguna fila", async () => {
    const r = await conTenant(ORG_PRUEBAS, () => correr({ contar: "1" }));
    expect(r.error).toBeNull();
    expect(r.cuerpo.data).toEqual([]);
    expect(r.cuerpo.total).toBeGreaterThanOrEqual(2);
  });

  it("GET con parámetros ambiguos → 400", async () => {
    const r = await conTenant(ORG_PRUEBAS, () => correr({ buscar: "a", q: "b" }));
    expect(r.error?.statusCode).toBe(400);
  });
});

// ── C. La herramienta del agente ─────────────────────────────────────────────

describe("la herramienta buscar_producto", () => {
  const herramienta = herramientaPorNombre("buscar_producto")!;

  it("existe y exige un texto", () => {
    expect(herramienta).toBeTruthy();
    expect("error" in herramienta.validar({})).toBe(true);
  });

  for (const vacio of ["", "   "]) {
    it(`rechaza un texto ${JSON.stringify(vacio)} antes de llamar a nada`, () => {
      const r = herramienta.validar({ texto: vacio });
      expect("error" in r).toBe(true);
    });
  }

  it("acepta un texto válido", () => {
    const r = herramienta.validar({ texto: SKU_A });
    expect("valor" in r).toBe(true);
  });

  it("manda los nombres CANÓNICOS, no los legados", () => {
    // Es la regresión exacta que se corrige: `q`/`limit` no los lee nadie, y el
    // término llegaba vacío. Se comprueba sobre el código fuente porque
    // `ejecutar` sale por HTTP y aquí no hay servidor.
    const fuente = require("node:fs").readFileSync("src/agent/herramientas.ts", "utf8");
    const bloque = fuente.slice(
      fuente.indexOf('nombre: "buscar_producto"'),
      fuente.indexOf('nombre: "consultar_stock"'),
    );
    expect(bloque).toContain("buscar: texto");
    expect(bloque).toContain("limite:");
    expect(bloque).not.toContain("q: String(args.texto)");
    expect(bloque).not.toMatch(/\blimit:/);
  });
});
