import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ejecutarReposicionAutomatica,
  validarReposicion,
  proveedorDelProducto,
} from "../src/services/reposicion.service";
import { LIMITES } from "../src/services/lib/limites";
import { obtenerEjecucion } from "../src/services/auditoria.service";
import { prisma } from "../src/utils/prisma";

// Integración contra la BD real. Lo que hay que verificar aquí es de dónde sale
// el proveedor —una inferencia sobre el historial de compras, porque el esquema
// no relaciona productos con proveedores— y que el servicio se detiene antes de
// recibir la mercancía.

let sede: number;
let proveedorViejo: number;
let proveedorReciente: number;
let conHistorial: number;
let sinHistorial: number;

const DIA = 86_400_000;
const haceDias = (d: number) => new Date(Date.now() - d * DIA);

async function limpiar() {
  await prisma.auditoriaEjecucion.deleteMany();
  await prisma.recomendacion.deleteMany();
  await prisma.alerta.deleteMany();
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.proveedor.deleteMany();
  await prisma.cliente.deleteMany();
  await prisma.sucursal.deleteMany();
}

async function ordenHistorica(opts: {
  proveedorId: number;
  productoId: number;
  costoUnitario: number;
  dias: number;
  estado?: "PENDIENTE" | "RECIBIDA" | "CANCELADA";
}) {
  return prisma.ordenCompra.create({
    data: {
      proveedorId: opts.proveedorId,
      sucursalId: sede,
      estado: opts.estado ?? "RECIBIDA",
      total: 100 * opts.costoUnitario,
      createdAt: haceDias(opts.dias),
      detalles: {
        create: [{ productoId: opts.productoId, cantidad: 100, costoUnitario: opts.costoUnitario }],
      },
    },
  });
}

async function recomendar(opts: {
  productoId?: number;
  destino?: number | null;
  cantidad?: number | null;
} = {}) {
  return prisma.recomendacion.create({
    data: {
      clave: `REPOSICION:${opts.productoId ?? conHistorial}:${opts.destino}:${Math.random()}`,
      tipo: "REPOSICION",
      prioridad: 1,
      puntuacion: 1_000,
      productoId: opts.productoId ?? conHistorial,
      sucursalOrigenId: null,
      sucursalDestinoId: opts.destino === undefined ? sede : opts.destino,
      cantidadSugerida: opts.cantidad === undefined ? 40 : opts.cantidad,
      causaRaiz: "Fixture: ninguna sede puede ceder unidades sin quedarse corta.",
      accion: "Emitir una orden de compra para la sede afectada.",
      siNoSeActua: "El quiebre continúa y se pierden ventas en los próximos días.",
      alternativas: "Ofrecer un producto sustituto mientras llega la mercancía.",
      impactoEstimado: 250_000,
      confianza: "ALTA",
      evidencia: { faltanEnDestino: 40 },
    },
  });
}

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();

  const s = await prisma.sucursal.create({ data: { codigo: "REP-S", nombre: "Sede" } });
  sede = s.id;

  const pv = await prisma.proveedor.create({ data: { nombre: "Proveedor antiguo" } });
  const pr = await prisma.proveedor.create({ data: { nombre: "Proveedor reciente" } });
  proveedorViejo = pv.id;
  proveedorReciente = pr.id;

  const a = await prisma.producto.create({
    data: { sku: "REP-CON", nombre: "Con historial", precio: 20_000, costo: 12_000 },
  });
  const b = await prisma.producto.create({
    data: { sku: "REP-SIN", nombre: "Sin historial", precio: 20_000, costo: 12_000 },
  });
  conHistorial = a.id;
  sinHistorial = b.id;

  // Tres compras al proveedor antiguo y una, más reciente, al otro.
  await ordenHistorica({ proveedorId: proveedorViejo, productoId: conHistorial, costoUnitario: 9_000, dias: 300 });
  await ordenHistorica({ proveedorId: proveedorViejo, productoId: conHistorial, costoUnitario: 9_500, dias: 280 });
  await ordenHistorica({ proveedorId: proveedorViejo, productoId: conHistorial, costoUnitario: 9_800, dias: 260 });
  await ordenHistorica({ proveedorId: proveedorReciente, productoId: conHistorial, costoUnitario: 11_000, dias: 30 });
});

describe("validarReposicion", () => {
  const base = { productoId: 1, sucursalDestinoId: 1, cantidadSugerida: 10 };

  it("acepta una petición bien formada", () => {
    expect(validarReposicion(base)).toBeNull();
  });

  it("rechaza cantidades no positivas y fracciones", () => {
    expect(validarReposicion({ ...base, cantidadSugerida: 0 })).toMatch(/positivo/);
    expect(validarReposicion({ ...base, cantidadSugerida: 1.5 })).toMatch(/entero/);
  });

  it("rechaza la falta de destino o de producto", () => {
    expect(validarReposicion({ ...base, sucursalDestinoId: null })).toMatch(/destino/);
    expect(validarReposicion({ ...base, productoId: null })).toMatch(/producto/);
  });
});

describe("de dónde sale el proveedor", () => {
  it("elige al más reciente, no al más frecuente", async () => {
    // El antiguo suma tres compras y el reciente solo una. Gana el reciente:
    // un proveedor con el que ya no se trabaja no debe ganar por volumen
    // histórico.
    const p = await proveedorDelProducto(conHistorial);
    expect(p?.proveedorId).toBe(proveedorReciente);
  });

  it("toma el último costo pagado, no el del catálogo", async () => {
    const p = await proveedorDelProducto(conHistorial);
    // `Producto.costo` es 12.000; lo que se pagó de verdad fueron 11.000.
    expect(p?.costoUnitario).toBe(11_000);
  });

  it("no inventa proveedor para un producto que nunca se compró", async () => {
    expect(await proveedorDelProducto(sinHistorial)).toBeNull();
  });

  it("ignora las órdenes canceladas", async () => {
    await prisma.ordenCompra.deleteMany();
    await ordenHistorica({
      proveedorId: proveedorReciente, productoId: conHistorial,
      costoUnitario: 11_000, dias: 10, estado: "CANCELADA",
    });
    expect(await proveedorDelProducto(conHistorial)).toBeNull();
  });
});

describe("emisión de la orden", () => {
  it("crea la orden en PENDIENTE con su línea", async () => {
    await recomendar();
    const r = await ejecutarReposicionAutomatica();

    expect(r.ordenesCreadas).toBe(1);
    expect(r.unidadesPedidas).toBe(40);

    const orden = await prisma.ordenCompra.findFirstOrThrow({
      where: { estado: "PENDIENTE" },
      include: { detalles: true },
    });
    expect(orden.proveedorId).toBe(proveedorReciente);
    expect(orden.sucursalId).toBe(sede);
    expect(orden.detalles).toHaveLength(1);
    expect(orden.detalles[0].cantidad).toBe(40);
    expect(orden.detalles[0].costoUnitario).toBe(11_000);
    expect(orden.total).toBe(40 * 11_000);
  });

  it("NO recibe la mercancía: el stock no se toca", async () => {
    // Recibir sumaría unidades que no han llegado. Es la línea que este
    // servicio no cruza, y la razón de que la recomendación quede EN_PROCESO.
    const antes = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    await recomendar();
    await ejecutarReposicionAutomatica();
    const despues = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    expect(despues._sum.cantidad).toBe(antes._sum.cantidad);
    expect(await prisma.movimientoInventario.count()).toBe(0);
  });

  it("deja la recomendación EN_PROCESO y enlazada a la orden", async () => {
    const rec = await recomendar();
    await ejecutarReposicionAutomatica();

    const orden = await prisma.ordenCompra.findFirstOrThrow({ where: { estado: "PENDIENTE" } });
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    // EN_PROCESO y no APLICADA: la orden está emitida, la mercancía no ha
    // llegado. La cierra quien la reciba.
    expect(despues.estado).toBe("EN_PROCESO");
    expect(despues.ordenCompraId).toBe(orden.id);
    expect((despues.evidencia as Record<string, unknown>).ejecucion).toMatchObject({
      ordenCompraId: orden.id,
      unidades: 40,
    });
  });

  it("anota de dónde salió el proveedor", async () => {
    const rec = await recomendar();
    await ejecutarReposicionAutomatica();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    const ej = (despues.evidencia as Record<string, Record<string, unknown>>).ejecucion;
    // Es una inferencia sobre el historial, no un dato maestro; quien revise la
    // orden tiene derecho a saberlo.
    expect(String(ej.proveedorInferidoDe)).toMatch(/compras previas/);
  });
});

describe("lo que impide emitir la orden", () => {
  it("no compra a un proveedor cualquiera si el producto no tiene historial", async () => {
    const rec = await recomendar({ productoId: sinHistorial });
    const r = await ejecutarReposicionAutomatica();

    expect(r.ordenesCreadas).toBe(0);
    expect(r.omitidas).toBe(1);
    expect(r.detalle[0].motivo).toMatch(/proveedor/);
    expect(await prisma.ordenCompra.count({ where: { estado: "PENDIENTE" } })).toBe(0);

    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    expect(despues.estado).toBe("NUEVA");
    expect((despues.evidencia as Record<string, unknown>).ejecucion).toMatchObject({
      omitida: expect.stringMatching(/proveedor/),
    });
  });

  it("se salta la recomendación mal formada sin detener a las demás", async () => {
    // Con cantidad `null`, que es lo peor que la base permite guardar: el CHECK
    // `Recomendacion_cantidad_positiva` del Bloque 1B ya impide almacenar un
    // cero, así que ese caso no puede llegar nunca al ejecutor.
    await recomendar({ cantidad: null });
    await recomendar();
    const r = await ejecutarReposicionAutomatica();
    expect(r.ordenesCreadas).toBe(1);
    expect(r.omitidas).toBe(1);
  });

  it("no emite nada si la sede de destino desapareció", async () => {
    const rec = await recomendar();
    await prisma.recomendacion.update({
      where: { id: rec.id },
      data: { sucursalDestinoId: null },
    });
    const r = await ejecutarReposicionAutomatica();
    expect(r.ordenesCreadas).toBe(0);
    expect(r.detalle[0].motivo).toMatch(/destino/);
  });

  it("respeta el tope por pasada", async () => {
    await recomendar();
    await recomendar();
    const r = await ejecutarReposicionAutomatica({ limite: 1 });
    expect(r.candidatas).toBe(1);
    expect(r.ordenesCreadas).toBe(1);
  });

  it("no vuelve a emitir la orden de una recomendación ya en curso", async () => {
    await recomendar();
    await ejecutarReposicionAutomatica();
    const segunda = await ejecutarReposicionAutomatica();
    expect(segunda.candidatas).toBe(0);
    expect(await prisma.ordenCompra.count({ where: { estado: "PENDIENTE" } })).toBe(1);
  });
});

describe("modo simulación", () => {
  it("no crea ninguna orden", async () => {
    await recomendar();
    const antes = await prisma.ordenCompra.count();

    const r = await ejecutarReposicionAutomatica({ modoSimulacion: true });

    expect(r.modo).toBe("SIMULACION");
    expect(r.ordenesCreadas).toBe(1);
    // Pero no queda ninguna: la transacción se revirtió entera.
    expect(await prisma.ordenCompra.count()).toBe(antes);
    expect(await prisma.ordenCompra.count({ where: { estado: "PENDIENTE" } })).toBe(0);
  });

  it("no cambia el estado de la recomendación", async () => {
    const rec = await recomendar();
    await ejecutarReposicionAutomatica({ modoSimulacion: true });
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    expect(despues.estado).toBe("NUEVA");
    expect(despues.ordenCompraId).toBeNull();
  });

  it("informa de lo que se habría comprado, con valor y proveedor", async () => {
    await recomendar();
    const r = await ejecutarReposicionAutomatica({ modoSimulacion: true });

    expect(r.ordenesSimuladas).toHaveLength(1);
    const o = r.ordenesSimuladas![0];
    expect(o.cantidad).toBe(40);
    expect(o.valor).toBeCloseTo(40 * 11_000, 2);
    expect(o.proveedorId).toBe(proveedorReciente);
    expect(r.valorTotalMovido).toBeCloseTo(40 * 11_000, 2);
  });

  it("llega a las mismas conclusiones que la ejecución real", async () => {
    await recomendar();
    const simulado = await ejecutarReposicionAutomatica({ modoSimulacion: true });
    const real = await ejecutarReposicionAutomatica();

    expect(real.ordenesCreadas).toBe(simulado.ordenesCreadas);
    expect(real.unidadesPedidas).toBe(simulado.unidadesPedidas);
    expect(real.valorTotalMovido).toBeCloseTo(simulado.valorTotalMovido, 2);
  });

  it("también avisa de lo que NO se podría comprar", async () => {
    await recomendar({ productoId: sinHistorial });
    const r = await ejecutarReposicionAutomatica({ modoSimulacion: true });

    expect(r.ordenesCreadas).toBe(0);
    expect(r.omitidas).toBe(1);
    expect(r.advertencias.some((a) => a.tipo === "SIN_PROVEEDOR")).toBe(true);
    // Y no escribe nada en la recomendación: simular no escribe.
    const rec = await prisma.recomendacion.findFirstOrThrow();
    expect((rec.evidencia as Record<string, unknown>).ejecucion).toBeUndefined();
  });
});

describe("límites de la corrida", () => {
  it("el tope de órdenes acota cuántas se emiten", async () => {
    await recomendar();
    await recomendar();
    await recomendar();
    const r = await ejecutarReposicionAutomatica({
      limites: { ...LIMITES, maxOrdenesPorCorrida: 2 },
    });
    expect(r.candidatas).toBe(2);
    expect(r.ordenesCreadas).toBe(2);
  });

  it("detiene la corrida al alcanzar el tope de valor", async () => {
    // Cada orden vale 440.000; con un tope de 1.000.000 caben dos.
    await recomendar();
    await recomendar();
    await recomendar();
    const r = await ejecutarReposicionAutomatica({
      limites: { ...LIMITES, maxValorTotalMovido: 1_000_000 },
    });

    expect(r.ordenesCreadas).toBe(2);
    expect(r.advertencias.some((a) => a.tipo === "TOPE_DE_CORRIDA")).toBe(true);
    expect(await prisma.ordenCompra.count({ where: { estado: "PENDIENTE" } })).toBe(2);
  });
});

describe("registro de auditoría", () => {
  it("deja constancia de la corrida real", async () => {
    await recomendar();
    const r = await ejecutarReposicionAutomatica({
      auditor: { actorEmail: "compras@ejemplo.invalid" },
    });

    const fila = await obtenerEjecucion(r.auditoriaId!);
    expect(fila.modo).toBe("REAL");
    expect(fila.actorEmail).toBe("compras@ejemplo.invalid");
    expect(fila.estado).toBe("EXITOSO");
    expect(fila.ordenesCreadas).toBe(1);
    expect(fila.valorTotalMovido).toBeCloseTo(40 * 11_000, 2);
    expect(fila.fechaFin).not.toBeNull();
  });

  it("también deja constancia de la simulación", async () => {
    await recomendar();
    const r = await ejecutarReposicionAutomatica({ modoSimulacion: true });
    expect((await obtenerEjecucion(r.auditoriaId!)).modo).toBe("SIMULACION");
  });

  it("una omisión no cuenta como fallo de la corrida", async () => {
    // Que un producto no tenga proveedor no es un fallo del sistema: es una
    // premisa que no se cumple. La corrida hizo lo que podía.
    await recomendar({ productoId: sinHistorial });
    const r = await ejecutarReposicionAutomatica();
    const fila = await obtenerEjecucion(r.auditoriaId!);
    expect(fila.estado).toBe("EXITOSO");
    expect(fila.ordenesCreadas).toBe(0);
  });
});
