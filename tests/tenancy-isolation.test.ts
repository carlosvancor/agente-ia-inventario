import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "../src/tenancy/contexto";
import { ORG_A, ORG_B } from "./setup";

/**
 * Dos organizaciones no se ven entre sí.
 *
 * ── Por qué los datos de las dos se PARECEN ──────────────────────────────────
 *
 * Mismo SKU, mismo código de sede, nombres de cliente equivalentes. Podría
 * parecer rebuscado; es al revés. Si cada organización tuviera datos distintos,
 * una consulta sin filtrar devolvería filas que a simple vista "no son las
 * mías" y la prueba pasaría por casualidad. Con datos gemelos, la única forma
 * de acertar es filtrar de verdad.
 *
 * Es además el caso realista: dos ferreterías tienen los mismos EAN y las dos
 * llaman "BOG-01" a su sede de Bogotá.
 *
 * ── Lo que esta suite NO demuestra ───────────────────────────────────────────
 *
 * Que la base impida el cruce. No lo impide: el aislamiento es de aplicación.
 * Un rol de PostgreSQL con acceso directo sigue viendo todas las filas. Eso es
 * RLS y está declarado fuera de FC-B.
 */

const SKU_COMPARTIDO = "SKU-GEMELO-1";
const CODIGO_COMPARTIDO = "SEDE-GEMELA";

/** Lo que se crea en cada organización, para poder identificarlo después. */
interface Semilla {
  sedeId: number;
  productoId: number;
  clienteId: number;
  ventaId: number;
}
const sembrado: Record<string, Semilla> = {};

async function sembrar(org: string, precio: number): Promise<Semilla> {
  return conTenant(org, async () => {
    const sede = await prisma.sucursal.upsert({
      where: { organizationId_codigo: { organizationId: org, codigo: CODIGO_COMPARTIDO } },
      update: {},
      create: { codigo: CODIGO_COMPARTIDO, nombre: `Sede de ${org}`, ciudad: "Bogotá" },
    });
    const producto = await prisma.producto.upsert({
      where: { organizationId_sku: { organizationId: org, sku: SKU_COMPARTIDO } },
      update: { precio, costo: precio * 0.8 },
      create: { sku: SKU_COMPARTIDO, nombre: `Gemelo de ${org}`, precio, costo: precio * 0.8 },
    });
    const nombreCliente = `Cliente gemelo de ${org}`;
    const cliente =
      (await prisma.cliente.findFirst({ where: { nombre: nombreCliente } })) ??
      (await prisma.cliente.create({ data: { nombre: nombreCliente, tipo: "MINORISTA" } }));
    const venta = await prisma.venta.create({
      data: {
        productoId: producto.id,
        sucursalId: sede.id,
        clienteId: cliente.id,
        sku: SKU_COMPARTIDO,
        nombre: producto.nombre,
        cantidad: 1,
        precioUnitario: precio,
        total: precio,
        costoUnitario: precio * 0.8,
      },
    });
    return { sedeId: sede.id, productoId: producto.id, clienteId: cliente.id, ventaId: venta.id };
  });
}

beforeAll(async () => {
  await sinTenantPorqueEsGlobal("crear las dos organizaciones de la prueba", async () => {
    for (const [id, nombre] of [
      [ORG_A, "Alpha S.A."],
      [ORG_B, "Beta Ltda."],
    ]) {
      await prisma.organizacion.upsert({ where: { id }, update: {}, create: { id, nombre } });
    }
  });
  // Precios distintos: si una consulta se cruzara, la cifra lo delata.
  sembrado[ORG_A] = await sembrar(ORG_A, 1000);
  sembrado[ORG_B] = await sembrar(ORG_B, 2000);
});

afterAll(async () => {
  for (const org of [ORG_A, ORG_B]) {
    await conTenant(org, async () => {
      await prisma.venta.deleteMany({});
      await prisma.cliente.deleteMany({});
      await prisma.inventario.deleteMany({});
      await prisma.producto.deleteMany({});
      await prisma.sucursal.deleteMany({});
    });
  }
});

describe("el mismo SKU y el mismo código de sede existen en las dos", () => {
  it("sembrar la segunda no chocó con la primera", () => {
    // Si las claves únicas siguieran siendo globales, el beforeAll habría
    // reventado antes de llegar aquí.
    expect(sembrado[ORG_A].productoId).not.toBe(sembrado[ORG_B].productoId);
    expect(sembrado[ORG_A].sedeId).not.toBe(sembrado[ORG_B].sedeId);
  });
});

describe("cada organización solo ve lo suyo", () => {
  for (const [org, otra] of [
    [ORG_A, ORG_B],
    [ORG_B, ORG_A],
  ]) {
    it(`${org}: el catálogo no incluye el producto de ${otra}`, async () => {
      const vistos = await conTenant(org, () =>
        prisma.producto.findMany({ where: { sku: SKU_COMPARTIDO }, select: { id: true } }),
      );
      expect(vistos.map((p) => p.id)).toEqual([sembrado[org].productoId]);
      expect(vistos.map((p) => p.id)).not.toContain(sembrado[otra].productoId);
    });

    it(`${org}: las sedes no incluyen la de ${otra}`, async () => {
      const ids = await conTenant(org, async () =>
        (await prisma.sucursal.findMany({ select: { id: true } })).map((s) => s.id),
      );
      expect(ids).toContain(sembrado[org].sedeId);
      expect(ids).not.toContain(sembrado[otra].sedeId);
    });

    it(`${org}: los clientes no incluyen los de ${otra}`, async () => {
      const ids = await conTenant(org, async () =>
        (await prisma.cliente.findMany({ select: { id: true } })).map((c) => c.id),
      );
      expect(ids).toContain(sembrado[org].clienteId);
      expect(ids).not.toContain(sembrado[otra].clienteId);
    });

    it(`${org}: las ventas no incluyen las de ${otra}`, async () => {
      const ids = await conTenant(org, async () =>
        (await prisma.venta.findMany({ select: { id: true } })).map((v) => v.id),
      );
      expect(ids).toContain(sembrado[org].ventaId);
      expect(ids).not.toContain(sembrado[otra].ventaId);
    });
  }
});

describe("conocer el id de otra organización no sirve de nada", () => {
  it("findUnique por id ajeno devuelve null, no la fila", async () => {
    const ajeno = await conTenant(ORG_A, () =>
      prisma.producto.findUnique({ where: { id: sembrado[ORG_B].productoId } }),
    );
    // Los ids son enteros secuenciales: adivinarlos es trivial. Que devuelva
    // `null` en vez de la fila es lo único que separa eso de una fuga.
    expect(ajeno).toBeNull();
  });

  it("findUnique por su propio id sí devuelve la fila", async () => {
    // El control: si lo anterior diera null por cualquier otro motivo, esta
    // aserción también fallaría y el falso verde quedaría al descubierto.
    const propio = await conTenant(ORG_A, () =>
      prisma.producto.findUnique({ where: { id: sembrado[ORG_A].productoId } }),
    );
    expect(propio?.id).toBe(sembrado[ORG_A].productoId);
  });

  it("update sobre una fila ajena no cambia nada", async () => {
    await expect(
      conTenant(ORG_A, () =>
        prisma.producto.update({
          where: { id: sembrado[ORG_B].productoId },
          data: { nombre: "PISADO POR ALPHA" },
        }),
      ),
    ).rejects.toThrow();

    const intacto = await conTenant(ORG_B, () =>
      prisma.producto.findUnique({ where: { id: sembrado[ORG_B].productoId } }),
    );
    expect(intacto?.nombre).toBe(`Gemelo de ${ORG_B}`);
  });

  it("delete sobre una fila ajena no la borra", async () => {
    await expect(
      conTenant(ORG_A, () =>
        prisma.cliente.delete({ where: { id: sembrado[ORG_B].clienteId } }),
      ),
    ).rejects.toThrow();

    const sigue = await conTenant(ORG_B, () =>
      prisma.cliente.findUnique({ where: { id: sembrado[ORG_B].clienteId } }),
    );
    expect(sigue).not.toBeNull();
  });

  it("deleteMany sin filtro solo borra lo propio", async () => {
    const antesB = await conTenant(ORG_B, () => prisma.venta.count());
    await conTenant(ORG_A, async () => {
      const propia = await prisma.venta.create({
        data: {
          productoId: sembrado[ORG_A].productoId,
          sucursalId: sembrado[ORG_A].sedeId,
          sku: SKU_COMPARTIDO,
          nombre: "Efímera",
          cantidad: 1,
          precioUnitario: 1,
          total: 1,
        },
      });
      expect(propia.id).toBeGreaterThan(0);
      // `deleteMany({})` parece "borra todo". Con la extensión, "todo" es todo
      // lo MÍO — y esa diferencia es la que evita que un script de limpieza de
      // un cliente vacíe la base de otro.
      await prisma.venta.deleteMany({});
    });
    const despuesB = await conTenant(ORG_B, () => prisma.venta.count());
    expect(despuesB).toBe(antesB);
    expect(despuesB).toBeGreaterThan(0);
  });
});

describe("una fila nueva nace en la organización del contexto", () => {
  it("create no necesita que se le diga el inquilino", async () => {
    const creado = await conTenant(ORG_A, () =>
      prisma.cliente.create({ data: { nombre: "Nacido en Alpha", tipo: "MINORISTA" } }),
    );
    expect(creado.organizationId).toBe(ORG_A);
  });

  it("un organizationId ajeno en los datos se ignora: manda el contexto", async () => {
    const creado = await conTenant(ORG_A, () =>
      prisma.cliente.create({
        // Es lo que intentaría quien quisiera escribir en otra organización.
        data: { nombre: "Intento de fuga", tipo: "MINORISTA", organizationId: ORG_B },
      }),
    );
    expect(creado.organizationId).toBe(ORG_A);
    expect(creado.organizationId).not.toBe(ORG_B);
  });
});
