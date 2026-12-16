import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import {
  COBERTURA_COSTO_MINIMA,
  SIN_COBERTURA,
  coberturaCosto,
  generarAlertasClientes,
  generarAlertasMargen,
  generarAlertasVentas,
} from "../src/services/alertas.service";
import { UMBRALES } from "../src/services/lib/alertas.config";

/**
 * Margen honesto cuando falta el costo histórico.
 *
 * ── El defecto que estas pruebas fijan ───────────────────────────────────────
 *
 * `Venta.costoUnitario` es el snapshot del costo al vender, y lo introdujo el
 * Bloque 1A. Las ventas anteriores no lo tienen: en la base de demo son el
 * 100 %. Tres detectores lo sustituían por cero con `COALESCE(costo, 0)`, y un
 * costo de cero significa un margen del 100 %.
 *
 * El caso peor era `VENTAS_EN_CAIDA`: calculaba `tasaMargen = margen / ventas`,
 * que con costo nulo daba exactamente 1,0, y proyectaba la caída íntegra de
 * facturación como pérdida de margen. Una cifra inventada con forma de cálculo,
 * que además viajaba al texto de las recomendaciones en pesos.
 *
 * La regla que se prueba aquí: sin costo NO hay margen. Ni cero, ni el costo
 * actual del catálogo —eso reescribiría el margen de meses cerrados cada vez
 * que alguien toca un precio—. Se declara que no se puede calcular y se dice
 * con qué se sustituyó.
 */

let sucursalId: number;
let productoId: number;
let clienteId: number;

const HOY = Date.now();
const diasAtras = (d: number) => new Date(HOY - d * 86_400_000);

async function limpiar() {
  await prisma.alerta.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.cliente.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.sucursal.deleteMany();
}

afterAll(async () => {
  await limpiar();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await limpiar();
  const suc = await prisma.sucursal.create({
    data: { codigo: "MRG-1", nombre: "Sede margen" },
  });
  const prod = await prisma.producto.create({
    data: { sku: "MRG-001", nombre: "Producto margen", precio: 100, costo: 90 },
  });
  const cli = await prisma.cliente.create({
    data: { nombre: "Cliente de prueba", sucursalPreferidaId: suc.id },
  });
  sucursalId = suc.id;
  productoId = prod.id;
  clienteId = cli.id;
});

/** Crea una venta. `costoUnitario: null` simula el historial anterior a 1A. */
async function venta(opts: {
  dias: number;
  cantidad: number;
  precio: number;
  costo: number | null;
  conCliente?: boolean;
}) {
  await prisma.venta.create({
    data: {
      productoId,
      sucursalId,
      sku: "MRG-001",
      nombre: "Producto margen",
      cantidad: opts.cantidad,
      precioUnitario: opts.precio,
      costoUnitario: opts.costo,
      total: opts.cantidad * opts.precio,
      createdAt: diasAtras(opts.dias),
      clienteId: opts.conCliente ? clienteId : null,
    },
  });
}

describe("coberturaCosto", () => {
  it("es 1 cuando todas las ventas traen costo", async () => {
    await venta({ dias: 5, cantidad: 10, precio: 100, costo: 90 });
    const c = await coberturaCosto(UMBRALES.ventanaDemandaDias);
    expect(c.cobertura).toBe(1);
  });

  it("es 1 cuando no hay ventas: no hay nada que distorsionar", async () => {
    const c = await coberturaCosto(UMBRALES.ventanaDemandaDias);
    expect(c.cobertura).toBe(1);
  });

  it("se mide sobre el importe, no sobre el número de ventas", async () => {
    // Una venta grande sin costo y nueve pequeñas con costo: por filas la
    // cobertura sería del 90 %, pero el dinero que queda fuera del cálculo es
    // la mitad. Lo que distorsiona un margen es el importe.
    await venta({ dias: 5, cantidad: 1, precio: 900, costo: null });
    for (let i = 0; i < 9; i++) {
      await venta({ dias: 5, cantidad: 1, precio: 100, costo: 90 });
    }
    const c = await coberturaCosto(UMBRALES.ventanaDemandaDias);
    expect(c.total).toBe(1800);
    expect(c.conCosto).toBe(900);
    expect(c.cobertura).toBe(0.5);
  });
});

describe("MARGEN_BAJO: no se pronuncia sin cobertura completa", () => {
  it("con cobertura total detecta el margen bajo", async () => {
    // Precio 100, costo 90: margen del 10 %, por debajo del mínimo (18 %).
    await venta({ dias: 5, cantidad: 20, precio: 100, costo: 90 });
    const alertas = await generarAlertasMargen();
    expect(alertas).toHaveLength(1);
    expect(alertas[0].tipo).toBe("MARGEN_BAJO");
  });

  it("con cobertura parcial NO emite nada, aunque las ventas con costo la disparen", async () => {
    // Las mismas ventas de margen bajo, más una sin costo. El detector
    // filtraba `IS NOT NULL` por fila, así que habría calculado el margen de la
    // muestra y lo habría presentado como el del producto.
    await venta({ dias: 5, cantidad: 20, precio: 100, costo: 90 });
    await venta({ dias: 5, cantidad: 20, precio: 100, costo: null });
    const c = await coberturaCosto(UMBRALES.ventanaDemandaDias);
    expect(c.cobertura).toBeLessThan(COBERTURA_COSTO_MINIMA);
    expect(await generarAlertasMargen()).toHaveLength(0);
  });

  it("sin ningún costo tampoco inventa un margen del 100 %", async () => {
    await venta({ dias: 5, cantidad: 20, precio: 100, costo: null });
    expect(await generarAlertasMargen()).toHaveLength(0);
  });
});

describe("VENTAS_EN_CAIDA: la tasa de margen sale solo de ventas con costo", () => {
  /**
   * Caída del 80 %, con ventas en las DOS ventanas.
   *
   * Tiene que quedar facturación reciente: la tasa de margen se calcula sobre
   * la ventana actual, así que una caída total dejaría el impacto en cero y la
   * prueba no mediría nada. Es el caso realista además: las ventas bajan, no
   * desaparecen.
   */
  async function caidaFuerte(costo: number | null) {
    await venta({ dias: 5, cantidad: 20, precio: 100, costo });   // ventana actual
    await venta({ dias: 40, cantidad: 50, precio: 100, costo });  // ventana previa
    await venta({ dias: 45, cantidad: 50, precio: 100, costo });  // ventana previa
  }

  it("con costos declara base MARGEN y una tasa real", async () => {
    await caidaFuerte(90);
    const [a] = await generarAlertasVentas();
    expect(a.tipo).toBe("VENTAS_EN_CAIDA");
    const ev = a.evidencia as Record<string, unknown>;
    expect(ev.baseImpacto).toBe("MARGEN");
    expect(ev.coberturaCostoPct).toBe(100);
  });

  it("sin costos NO publica una tasa de margen del 100 %", async () => {
    await caidaFuerte(null);
    const [a] = await generarAlertasVentas();
    const ev = a.evidencia as Record<string, unknown>;

    // Lo esencial: la alerta ya no afirma nada sobre el margen.
    expect(ev.baseImpacto).toBe("INGRESOS");
    expect(ev.motivo).toBe(SIN_COBERTURA);
    expect(ev).not.toHaveProperty("tasaMargen");
    // Y la fórmula dice en texto qué se midió, para quien lea la evidencia.
    expect(String(ev.formula)).toContain("facturación");
  });

  it("la cobertura declarada refleja lo que había", async () => {
    await caidaFuerte(null);
    const [a] = await generarAlertasVentas();
    expect((a.evidencia as Record<string, unknown>).coberturaCostoPct).toBe(0);
  });
});

describe("CLIENTE_INACTIVO: no promete margen que no puede calcular", () => {
  /** Un cliente con historia y luego callado más del umbral. */
  async function clienteQueSeFue(costo: number | null) {
    await venta({ dias: 300, cantidad: 50, precio: 100, costo, conCliente: true });
    await venta({ dias: 200, cantidad: 50, precio: 100, costo, conCliente: true });
  }

  it("con costos habla de margen", async () => {
    await clienteQueSeFue(90);
    const [a] = await generarAlertasClientes();
    expect(a.tipo).toBe("CLIENTE_INACTIVO");
    const ev = a.evidencia as Record<string, unknown>;
    expect(ev.baseImpacto).toBe("MARGEN");
    expect(a.causaRaiz).toContain("de margen");
  });

  it("sin costos habla de facturación, y lo dice", async () => {
    await clienteQueSeFue(null);
    const [a] = await generarAlertasClientes();
    const ev = a.evidencia as Record<string, unknown>;

    expect(ev.baseImpacto).toBe("INGRESOS");
    expect(ev.motivo).toBe(SIN_COBERTURA);
    expect(ev).not.toHaveProperty("margenPorDia");
    // El texto de la alerta es lo que acaba leyendo una persona: no puede
    // llamar margen a una facturación.
    expect(a.causaRaiz).not.toContain("de margen");
    expect(a.causaRaiz).toContain("facturados");
  });

  it("la cobertura se mide por cliente, no sobre el total de la base", async () => {
    // Este cliente no tiene ni un costo; otro cliente sí. La cobertura global
    // sería parcial, pero la de ESTE cliente es cero y es la que decide.
    await clienteQueSeFue(null);
    await venta({ dias: 5, cantidad: 10, precio: 100, costo: 90 });
    const [a] = await generarAlertasClientes();
    expect((a.evidencia as Record<string, unknown>).coberturaCostoPct).toBe(0);
  });
});
