import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "../src/tenancy/contexto";
import { sembrarMultiTenant } from "../scripts/seed-multi-tenant";

/**
 * El seed deja dos organizaciones con datos separados.
 *
 * ── Por qué el seed merece su propia prueba ──────────────────────────────────
 *
 * Porque es el que crea el escenario donde todo lo demás se demuestra. Un seed
 * que se equivoque —que meta las filas de Beta en Alpha, por ejemplo— haría que
 * las pruebas de aislamiento pasaran mirando un caso que no es el que dicen
 * mirar.
 *
 * Y porque siembra a propósito datos GEMELOS: el mismo SKU y el mismo código de
 * sede en las dos. Si las claves únicas volvieran a ser globales, el seed
 * fallaría al insertar la segunda organización, y este archivo es el que lo
 * detecta.
 *
 * ── Destino ──────────────────────────────────────────────────────────────────
 *
 * Base `*_test`, la que resuelve `tests/db-url.ts` con sus cuatro cerrojos.
 * Este archivo NO invoca el script por línea de comandos: importa su función y
 * la ejecuta, así que el guardián de `db-guard.ts` —que es quien decide contra
 * qué base puede correr el script— no interviene aquí y no hace falta que lo
 * haga: el destino ya lo fijó `setup.ts`.
 */

const ORG_A = "org-alpha";
const ORG_B = "org-beta";
const SKU_GEMELO = "SKU-0001";
const SEDE_GEMELA = "BOG-01";

let resumen: Record<string, unknown>;

beforeAll(async () => {
  resumen = await sembrarMultiTenant();
}, 120_000);

afterAll(async () => {
  // Se limpia lo sembrado para no dejar el escenario a las suites siguientes.
  for (const org of [ORG_A, ORG_B]) {
    await conTenant(org, async () => {
      await prisma.venta.deleteMany({});
      await prisma.inventario.deleteMany({});
      await prisma.cliente.deleteMany({});
      await prisma.producto.deleteMany({});
      await prisma.usuario.deleteMany({});
      await prisma.sucursal.deleteMany({});
    });
  }
});

describe("crea las dos organizaciones", () => {
  it("ambas existen en la tabla", async () => {
    const orgs = await sinTenantPorqueEsGlobal("listar organizaciones", () =>
      prisma.organizacion.findMany({ where: { id: { in: [ORG_A, ORG_B] } } }),
    );
    expect(orgs.map((o) => o.id).sort()).toEqual([ORG_A, ORG_B]);
  });

  it("el resumen informa de las dos", () => {
    expect(Object.keys(resumen).sort()).toEqual([ORG_A, ORG_B]);
  });
});

describe("cada organización recibe su propio conjunto", () => {
  for (const org of [ORG_A, ORG_B]) {
    it(`${org}: tiene sedes, catálogo, personas y clientes`, async () => {
      const conteos = await conTenant(org, async () => ({
        sedes: await prisma.sucursal.count(),
        productos: await prisma.producto.count(),
        usuarios: await prisma.usuario.count(),
        clientes: await prisma.cliente.count(),
        inventario: await prisma.inventario.count(),
        ventas: await prisma.venta.count(),
      }));
      expect(conteos.sedes).toBe(3);
      expect(conteos.productos).toBe(20);
      expect(conteos.usuarios).toBe(3);
      expect(conteos.clientes).toBe(4);
      expect(conteos.inventario).toBe(60); // 3 sedes × 20 productos
      expect(conteos.ventas).toBeGreaterThan(0);
    });

    it(`${org}: sus usuarios llevan su organización`, async () => {
      const usuarios = await conTenant(org, () =>
        prisma.usuario.findMany({ select: { email: true, organizationId: true } }),
      );
      expect(usuarios).toHaveLength(3);
      for (const u of usuarios) {
        expect(u.organizationId).toBe(org);
        // TLD reservado por la RFC 2606: estas cuentas no pueden recibir correo.
        expect(u.email.endsWith("@ejemplo.invalid")).toBe(true);
      }
    });
  }
});

describe("los datos gemelos coexisten sin chocar", () => {
  it("el mismo SKU existe en las dos, con id distinto", async () => {
    const enA = await conTenant(ORG_A, () =>
      prisma.producto.findFirst({ where: { sku: SKU_GEMELO } }),
    );
    const enB = await conTenant(ORG_B, () =>
      prisma.producto.findFirst({ where: { sku: SKU_GEMELO } }),
    );
    expect(enA).not.toBeNull();
    expect(enB).not.toBeNull();
    expect(enA!.id).not.toBe(enB!.id);
  });

  it("el mismo código de sede existe en las dos", async () => {
    const enA = await conTenant(ORG_A, () =>
      prisma.sucursal.findFirst({ where: { codigo: SEDE_GEMELA } }),
    );
    const enB = await conTenant(ORG_B, () =>
      prisma.sucursal.findFirst({ where: { codigo: SEDE_GEMELA } }),
    );
    expect(enA!.id).not.toBe(enB!.id);
  });

  it("los precios difieren, así que un cruce se notaría", async () => {
    // Es el detalle que convierte "no vi filas de más" en "vi exactamente las
    // mías": si una consulta se cruzara de inquilino devolvería un precio que
    // no cuadra, en vez de una cifra plausible.
    const precio = async (org: string) =>
      (await conTenant(org, () => prisma.producto.findFirst({ where: { sku: SKU_GEMELO } })))!
        .precio;
    expect(await precio(ORG_A)).not.toBe(await precio(ORG_B));
  });
});

describe("ninguna organización ve lo de la otra", () => {
  it("el catálogo de Alpha no contiene productos de Beta", async () => {
    const idsB = await conTenant(ORG_B, async () =>
      (await prisma.producto.findMany({ select: { id: true } })).map((p) => p.id),
    );
    const idsA = await conTenant(ORG_A, async () =>
      (await prisma.producto.findMany({ select: { id: true } })).map((p) => p.id),
    );
    expect(idsA.some((id) => idsB.includes(id))).toBe(false);
  });

  it("las ventas de cada una suman solo lo suyo", async () => {
    const total = async (org: string) =>
      (await conTenant(org, () => prisma.venta.aggregate({ _sum: { total: true } })))._sum.total ??
      0;
    const a = await total(ORG_A);
    const b = await total(ORG_B);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    expect(a).not.toBe(b);
  });
});

describe("el seed es idempotente", () => {
  it("correrlo dos veces no duplica nada", async () => {
    const antes = await conTenant(ORG_A, async () => ({
      productos: await prisma.producto.count(),
      sedes: await prisma.sucursal.count(),
      usuarios: await prisma.usuario.count(),
    }));

    await sembrarMultiTenant();

    const despues = await conTenant(ORG_A, async () => ({
      productos: await prisma.producto.count(),
      sedes: await prisma.sucursal.count(),
      usuarios: await prisma.usuario.count(),
    }));
    expect(despues).toEqual(antes);
  }, 120_000);
});
