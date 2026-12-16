import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { prisma } from "../src/utils/prisma";
import {
  conTenant,
  tenantActual,
  fijarTenantPorDefecto,
  TenantAusenteError,
} from "../src/tenancy/contexto";
import { ORG_PRUEBAS } from "./setup";

/**
 * Sin organización no se consulta nada. Ni siquiera se lee.
 *
 * ── Por qué las lecturas también ─────────────────────────────────────────────
 *
 * Podría argumentarse que una lectura sin filtro es inofensiva porque no
 * escribe. Es al revés: **una lectura sin filtro ES la fuga**. Devuelve las
 * filas de todos los clientes a quien preguntó, que es exactamente el daño que
 * la tenancy existe para impedir. Una escritura sin filtro corrompe datos; una
 * lectura sin filtro los entrega.
 *
 * ── Cómo consigue esta suite quedarse sin contexto ───────────────────────────
 *
 * `tests/setup.ts` da a todas las pruebas una organización por defecto, para que
 * las 570 de negocio no fallen por algo que no están comprobando. Aquí se retira
 * a propósito en cada caso y se repone al terminar. Es lo que hace que el
 * respaldo del arné no tape la garantía que se quiere demostrar.
 */

beforeEach(() => {
  // Fuera el respaldo del arnés: esta suite necesita el estado real de
  // producción, que es "no hay organización".
  fijarTenantPorDefecto(null);
});

afterEach(() => {
  fijarTenantPorDefecto(ORG_PRUEBAS);
});

/**
 * Ejecuta sin ninguna organización en el contexto.
 *
 * `almacen.run` con un contexto vacío no existe como API, así que se usa el
 * hecho de que las pruebas corren en su propio contexto: basta con no abrir
 * ninguno y haber retirado el respaldo.
 */
const sinOrganizacion = <T>(fn: () => Promise<T>) => fn();

describe("las lecturas se niegan a ejecutarse sin organización", () => {
  for (const [nombre, consulta] of [
    ["Producto.findMany", () => prisma.producto.findMany()],
    ["Cliente.findFirst", () => prisma.cliente.findFirst()],
    ["Venta.count", () => prisma.venta.count()],
    ["Sucursal.findMany", () => prisma.sucursal.findMany()],
    ["Inventario.aggregate", () => prisma.inventario.aggregate({ _sum: { cantidad: true } })],
    ["AuditoriaEjecucion.findMany", () => prisma.auditoriaEjecucion.findMany()],
  ] as const) {
    it(`${nombre} lanza TenantAusenteError`, async () => {
      await expect(sinOrganizacion(consulta)).rejects.toThrow(TenantAusenteError);
    });
  }

  it("el error nombra la operación, para poder arreglarla", async () => {
    await expect(sinOrganizacion(() => prisma.producto.findMany())).rejects.toThrow(
      /Producto\.findMany/,
    );
  });
});

describe("las escrituras se niegan igual", () => {
  it("create lanza en vez de crear una fila huérfana", async () => {
    await expect(
      sinOrganizacion(() =>
        prisma.cliente.create({ data: { nombre: "Sin dueño", tipo: "MINORISTA" } }),
      ),
    ).rejects.toThrow(TenantAusenteError);
  });

  it("updateMany lanza en vez de tocar las filas de todos", async () => {
    await expect(
      sinOrganizacion(() => prisma.producto.updateMany({ data: { precio: 0 } })),
    ).rejects.toThrow(TenantAusenteError);
  });

  it("deleteMany lanza en vez de vaciar la base entera", async () => {
    // Es el caso que más duele: `deleteMany({})` sin filtro sobre una base
    // multi-cliente borraría los datos de todos los clientes a la vez.
    await expect(sinOrganizacion(() => prisma.venta.deleteMany({}))).rejects.toThrow(
      TenantAusenteError,
    );
  });
});

describe("una organización inválida no escribe nada", () => {
  it("crear en una organización inexistente lo rechaza la base", async () => {
    // No lo para la aplicación sino la clave foránea, y está bien que así sea:
    // una comprobación en Node se puede olvidar, un FOREIGN KEY no.
    await expect(
      conTenant("org-que-no-existe", () =>
        prisma.cliente.create({ data: { nombre: "Fantasma", tipo: "MINORISTA" } }),
      ),
    ).rejects.toThrow();
  });

  it("y la fila no queda a medias", async () => {
    await conTenant("org-que-no-existe", async () => {
      await prisma.cliente
        .create({ data: { nombre: "Fantasma 2", tipo: "MINORISTA" } })
        .catch(() => null);
    });
    const rastro = await conTenant(ORG_PRUEBAS, () =>
      prisma.cliente.findFirst({ where: { nombre: "Fantasma 2" } }),
    );
    expect(rastro).toBeNull();
  });

  it("leer desde una organización inexistente devuelve vacío, no todo", async () => {
    const filas = await conTenant("org-que-no-existe", () => prisma.producto.findMany());
    // La distinción importa: si el filtro se ignorara por no encontrar la
    // organización, esto devolvería el catálogo de todos los clientes.
    expect(filas).toEqual([]);
  });

  it("un id vacío no abre contexto: lanza al intentarlo", () => {
    expect(() => conTenant("   ", async () => null)).toThrow(TenantAusenteError);
  });
});

describe("el contexto no se escapa de su ámbito", () => {
  it("fuera de conTenant no queda organización colgando", async () => {
    await conTenant("org-alpha", async () => {
      expect(tenantActual()).toBe("org-alpha");
    });
    // Si `conTenant` usara `enterWith` en vez de `run`, esto valdría
    // "org-alpha" y la siguiente petición heredaría el inquilino de la
    // anterior. Es la razón de que el servidor no use `enterWith`.
    expect(tenantActual()).toBeNull();
  });

  it("dos contextos anidados no se pisan", async () => {
    await conTenant("org-alpha", async () => {
      expect(tenantActual()).toBe("org-alpha");
      await conTenant("org-beta", async () => {
        expect(tenantActual()).toBe("org-beta");
      });
      expect(tenantActual()).toBe("org-alpha");
    });
  });
});

describe("el respaldo del arnés no existe en producción", () => {
  it("fijarTenantPorDefecto lanza si NODE_ENV es production", () => {
    const previo = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect(() => fijarTenantPorDefecto("org-alpha")).toThrow(/producción/);
    } finally {
      process.env.NODE_ENV = previo;
    }
  });
});
