import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOrdenCompra,
  recibirOrdenCompra,
} from "../src/services/compras.service";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";

// Integración contra la BD real (`*_test`), igual que inventory.service.test.ts y
// por el mismo motivo: lo que hay que verificar de `recibirOrdenCompra` es el
// comportamiento del `upsert` sobre el índice único (sucursalId, productoId) y el
// rollback de la transacción. Ambas cosas son SQL; un mock solo comprobaría que
// llamamos a Prisma con ciertos argumentos.

let sucursalId: number;
let proveedorId: number;
// Producto A empieza CON fila en Inventario; producto B empieza SIN ella. Así un
// mismo `recibirOrdenCompra` ejercita las dos ramas del upsert (update y create).
let productoConStockId: number;
let productoSinStockId: number;

const STOCK_INICIAL_A = 10;

// Orden por FKs: DetalleCompra → OrdenCompra → Proveedor, e Inventario y
// MovimientoInventario antes que Producto y Sucursal.
//
// ⚠️ Este archivo DEBE dejar vacías las tablas de compras: `limpiar()` de
// inventory.service.test.ts no las conoce, y una OrdenCompra huérfana haría
// fallar su `producto.deleteMany()` por violación de FK.
async function limpiar() {
  // Traslado antes que Producto y Sucursal: sus FK son RESTRICT a proposito.
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.proveedor.deleteMany();
  await prisma.sucursal.deleteMany();
}

beforeAll(limpiar);

afterAll(async () => {
  await limpiar();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await limpiar();

  const sucursal = await prisma.sucursal.create({
    data: { codigo: "SUC-COMPRAS", nombre: "Sucursal de compras" },
  });
  const proveedor = await prisma.proveedor.create({
    data: { nombre: "Proveedor de prueba", tipo: "MAYORISTA" },
  });
  const productoA = await prisma.producto.create({
    data: { sku: "COMP-A", nombre: "Producto A", precio: 10, costo: 6 },
  });
  const productoB = await prisma.producto.create({
    data: { sku: "COMP-B", nombre: "Producto B", precio: 20, costo: 12 },
  });

  sucursalId = sucursal.id;
  proveedorId = proveedor.id;
  productoConStockId = productoA.id;
  productoSinStockId = productoB.id;

  await prisma.inventario.create({
    data: {
      sucursalId,
      productoId: productoConStockId,
      cantidad: STOCK_INICIAL_A,
    },
  });
});

describe("createOrdenCompra", () => {
  it("resuelve el SKU a productoId y calcula el total de la orden", async () => {
    // Una línea por id y otra por sku: el servicio acepta ambas formas y la
    // segunda obliga a resolver el producto contra la BD.
    const orden = await createOrdenCompra({
      proveedorId,
      sucursalId,
      lineas: [
        { productoId: productoConStockId, cantidad: 5, costoUnitario: 6.5 },
        { sku: "COMP-B", cantidad: 3, costoUnitario: 12.25 },
      ],
    });

    expect(orden.estado).toBe("PENDIENTE");
    expect(orden.recibidaEn).toBeNull();
    expect(orden.detalles).toHaveLength(2);

    // 5 × 6.50 + 3 × 12.25 = 32.50 + 36.75 = 69.25
    expect(orden.total).toBe(69.25);

    // El SKU quedó resuelto al id real, no guardado como texto.
    const lineaB = orden.detalles.find(
      (d) => d.productoId === productoSinStockId,
    );
    expect(lineaB).toBeDefined();
    expect(lineaB?.cantidad).toBe(3);
  });

  it("lanza 400 y no persiste nada si una línea trae cantidad inválida", async () => {
    await expect(
      createOrdenCompra({
        proveedorId,
        sucursalId,
        lineas: [
          { productoId: productoConStockId, cantidad: 5, costoUnitario: 6 },
          { productoId: productoSinStockId, cantidad: 0, costoUnitario: 3 },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // La validación corre antes de tocar la BD: ni la línea válida se guardó.
    expect(await prisma.ordenCompra.count()).toBe(0);
    expect(await prisma.detalleCompra.count()).toBe(0);
  });

  it("lanza 404 si el SKU de una línea no existe", async () => {
    await expect(
      createOrdenCompra({
        proveedorId,
        sucursalId,
        lineas: [{ sku: "NO-EXISTE", cantidad: 1, costoUnitario: 1 }],
      }),
    ).rejects.toThrow(AppError);

    expect(await prisma.ordenCompra.count()).toBe(0);
  });
});

describe("recibirOrdenCompra", () => {
  it("suma al stock existente, crea la fila que faltaba y marca la orden RECIBIDA", async () => {
    const orden = await createOrdenCompra({
      proveedorId,
      sucursalId,
      lineas: [
        { productoId: productoConStockId, cantidad: 25, costoUnitario: 6 },
        { productoId: productoSinStockId, cantidad: 7, costoUnitario: 12 },
      ],
    });

    const recibida = await recibirOrdenCompra(orden.id);

    expect(recibida.estado).toBe("RECIBIDA");
    expect(recibida.recibidaEn).toBeInstanceOf(Date);

    // Rama `update` del upsert: la fila existía con 10 y sube a 35.
    const invA = await prisma.inventario.findUniqueOrThrow({
      where: {
        sucursalId_productoId: { sucursalId, productoId: productoConStockId },
      },
    });
    expect(invA.cantidad).toBe(STOCK_INICIAL_A + 25);

    // Rama `create`: no había fila para el producto B y se crea con la cantidad
    // recibida, no con 0 + incremento.
    const invB = await prisma.inventario.findUniqueOrThrow({
      where: {
        sucursalId_productoId: { sucursalId, productoId: productoSinStockId },
      },
    });
    expect(invB.cantidad).toBe(7);
  });

  it("recibir dos veces lanza 409 y no vuelve a sumar el stock", async () => {
    const orden = await createOrdenCompra({
      proveedorId,
      sucursalId,
      lineas: [
        { productoId: productoConStockId, cantidad: 25, costoUnitario: 6 },
      ],
    });

    await recibirOrdenCompra(orden.id);

    await expect(recibirOrdenCompra(orden.id)).rejects.toMatchObject({
      statusCode: 409,
    });

    // Lo que importa del guard por estado: sin él, un doble clic duplicaría la
    // entrada de mercancía.
    const inv = await prisma.inventario.findUniqueOrThrow({
      where: {
        sucursalId_productoId: { sucursalId, productoId: productoConStockId },
      },
    });
    expect(inv.cantidad).toBe(STOCK_INICIAL_A + 25);
  });

  it("lanza 404 si la orden no existe", async () => {
    await expect(recibirOrdenCompra(999_999)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Bloque 1A — concurrencia en la recepción
//
// `recibirOrdenCompra` sumaba stock con un `upsert` que NO tocaba `version`.
// Sumar no puede dejar stock negativo, así que el riesgo no era perder unidades
// sino volver invisible el movimiento: un ajuste con la versión de antes de la
// recepción seguía encajando y la pisaba. Es el mismo defecto que ya se corrigió
// en `processVenta`.
// ─────────────────────────────────────────────────────────────────────────────
describe("recibirOrdenCompra — concurrencia y ledger", () => {
  const crearOrden = (productoId: number, cantidad: number) =>
    createOrdenCompra({
      proveedorId,
      sucursalId,
      lineas: [{ productoId, cantidad, costoUnitario: 5 }],
    });

  const stockDe = (productoId: number) =>
    prisma.inventario.findFirstOrThrow({ where: { sucursalId, productoId } });

  it("incrementa la cantidad y también la versión", async () => {
    const antes = await stockDe(productoConStockId);
    const orden = await crearOrden(productoConStockId, 25);

    await recibirOrdenCompra(orden.id);

    const despues = await stockDe(productoConStockId);
    expect(despues.cantidad).toBe(antes.cantidad + 25);
    expect(despues.version).toBe(antes.version + 1);
  });

  it("un ajuste con la versión de ANTES de la recepción recibe 409", async () => {
    const antes = await stockDe(productoConStockId);
    const orden = await crearOrden(productoConStockId, 25);
    await recibirOrdenCompra(orden.id);

    // El operador guarda con la versión que leyó antes de que entrara la
    // mercancía. Antes del arreglo esto pasaba y borraba la recepción.
    const { adjustStock } = await import("../src/services/inventory.service");
    await expect(
      adjustStock("COMP-A", sucursalId, 1, { version: antes.version }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const fila = await stockDe(productoConStockId);
    expect(fila.cantidad).toBe(antes.cantidad + 25);
  });

  it("el asiento COMPRA declara campoAfectado y apunta a la orden", async () => {
    const orden = await crearOrden(productoConStockId, 10);
    await recibirOrdenCompra(orden.id);

    const asiento = await prisma.movimientoInventario.findFirstOrThrow({
      where: { tipo: "COMPRA", productoId: productoConStockId },
      orderBy: { id: "desc" },
    });
    expect(asiento.campoAfectado).toBe("cantidad");
    expect(asiento.entidadTipo).toBe("COMPRA");
    expect(asiento.entidadId).toBe(orden.id);
  });

  it("crea la fila y su asiento cuando la sede no tenía el producto", async () => {
    const orden = await crearOrden(productoSinStockId, 40);

    await recibirOrdenCompra(orden.id);

    const fila = await stockDe(productoSinStockId);
    expect(fila.cantidad).toBe(40);
    expect(fila.reservada).toBe(0);
    expect(fila.cuarentena).toBe(0);
    const asiento = await prisma.movimientoInventario.findFirstOrThrow({
      where: { productoId: productoSinStockId },
    });
    expect(asiento).toMatchObject({
      tipo: "COMPRA",
      cantidadAntes: 0,
      delta: 40,
      cantidadDespues: 40,
      campoAfectado: "cantidad",
    });
  });

  it("no permite recibir dos veces: la segunda da 409 y no duplica ledger", async () => {
    const antes = await stockDe(productoConStockId);
    const orden = await crearOrden(productoConStockId, 15);

    await recibirOrdenCompra(orden.id);
    await expect(recibirOrdenCompra(orden.id)).rejects.toMatchObject({
      statusCode: 409,
    });

    const fila = await stockDe(productoConStockId);
    expect(fila.cantidad).toBe(antes.cantidad + 15);
    expect(fila.version).toBe(antes.version + 1);
    const asientos = await prisma.movimientoInventario.count({
      where: { entidadTipo: "COMPRA", entidadId: orden.id },
    });
    expect(asientos).toBe(1);
  });

  it("dos recepciones simultáneas de la MISMA orden: una gana, la otra 409", async () => {
    const antes = await stockDe(productoConStockId);
    const orden = await crearOrden(productoConStockId, 20);

    const res = await Promise.allSettled([
      recibirOrdenCompra(orden.id),
      recibirOrdenCompra(orden.id),
    ]);
    const oks = res.filter((r) => r.status === "fulfilled").length;
    const conflictos = res.filter(
      (r) =>
        r.status === "rejected" && (r.reason as AppError).statusCode === 409,
    ).length;

    expect(oks).toBe(1);
    expect(oks + conflictos).toBe(2);

    // Lo esencial: el stock sube UNA sola vez y hay UN solo asiento.
    const fila = await stockDe(productoConStockId);
    expect(fila.cantidad).toBe(antes.cantidad + 20);
    const asientos = await prisma.movimientoInventario.count({
      where: { entidadTipo: "COMPRA", entidadId: orden.id },
    });
    expect(asientos).toBe(1);
  });
});
