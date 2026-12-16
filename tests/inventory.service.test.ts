import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { adjustStock, processVenta } from "../src/services/inventory.service";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";

// Tests de integración contra una BD Postgres real (`*_test`), no mocks.
// Motivo: lo que importa de `adjustStock` y `processVenta` es el comportamiento
// del `upsert` sobre el índice único compuesto (sucursalId, productoId) y el del
// bloqueo optimista sobre `version`, que son SQL puro. Un mock solo verificaría
// que llamamos a Prisma con ciertos argumentos, cosa que ya se ve leyendo el
// código — y en concreto NO detectaría el defecto que motivó estas pruebas: que
// una venta cambiara el stock sin tocar la versión.

let sucursalId: number;
let productoId: number;

// Orden importante: MovimientoInventario, Venta e Inventario referencian a
// Sucursal y Producto por FK, así que se borran primero.
async function limpiar() {
  // Traslado antes que Producto y Sucursal: sus FK son RESTRICT a propósito.
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.producto.deleteMany();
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
    data: { codigo: "SUC-TEST", nombre: "Sucursal de prueba" },
  });
  const producto = await prisma.producto.create({
    data: {
      sku: "TEST-001",
      nombre: "Producto de prueba",
      precio: 10,
      costo: 8,
    },
  });

  sucursalId = sucursal.id;
  productoId = producto.id;
});

describe("adjustStock", () => {
  it("lanza AppError 404 si el SKU no existe", async () => {
    await expect(adjustStock("NO-EXISTE", sucursalId, 5)).rejects.toThrow(
      AppError,
    );

    await expect(adjustStock("NO-EXISTE", sucursalId, 5)).rejects.toMatchObject(
      { statusCode: 404 },
    );
  });

  it("crea la fila de inventario si no existía para (sucursalId, productoId)", async () => {
    expect(await prisma.inventario.count()).toBe(0);

    const { inventario, producto } = await adjustStock(
      "TEST-001",
      sucursalId,
      42,
    );

    expect(inventario.cantidad).toBe(42);
    expect(inventario.sucursalId).toBe(sucursalId);
    expect(inventario.productoId).toBe(productoId);
    expect(producto.sku).toBe("TEST-001");
    expect(await prisma.inventario.count()).toBe(1);
  });

  it("actualiza la cantidad si la fila ya existía, sin duplicarla", async () => {
    await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100 },
    });

    const { inventario } = await adjustStock("TEST-001", sucursalId, 7);

    expect(inventario.cantidad).toBe(7);
    expect(await prisma.inventario.count()).toBe(1);
  });

  it("aplica trim al SKU antes de buscar", async () => {
    const { producto } = await adjustStock("  TEST-001  ", sucursalId, 3);

    expect(producto.sku).toBe("TEST-001");
    expect(await prisma.inventario.count()).toBe(1);
  });

  // Contrato: una sucursal inexistente es un recurso que falta, no un fallo
  // interno. Antes el `upsert` reventaba con P2003 de Prisma y el middleware lo
  // traducía a 500; ahora el servicio valida el recurso y lanza 404, simétrico
  // con el caso del SKU.
  it("lanza AppError 404 'Sucursal no encontrada' si la sucursal no existe", async () => {
    const inexistente = sucursalId + 99_999;

    await expect(adjustStock("TEST-001", inexistente, 5)).rejects.toThrow(
      AppError,
    );

    await expect(adjustStock("TEST-001", inexistente, 5)).rejects.toMatchObject(
      { statusCode: 404, message: "Sucursal no encontrada" },
    );

    expect(await prisma.inventario.count()).toBe(0);
  });

  it("acepta cantidad 0 (el servicio no valida rangos; eso lo hace el controlador)", async () => {
    const { inventario } = await adjustStock("TEST-001", sucursalId, 0);
    expect(inventario.cantidad).toBe(0);
  });

  // ── Ledger (R7) ────────────────────────────────────────────────────────────

  it("registra un asiento con cantidadAntes/delta/cantidadDespues correctos", async () => {
    await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100 },
    });

    await adjustStock("TEST-001", sucursalId, 80, { motivo: "conteo físico" });

    const movimientos = await prisma.movimientoInventario.findMany();
    expect(movimientos).toHaveLength(1);
    expect(movimientos[0]).toMatchObject({
      productoId,
      sucursalId,
      tipo: "AJUSTE",
      cantidadAntes: 100,
      delta: -20,
      cantidadDespues: 80,
      motivo: "conteo físico",
      origen: "API",
      actor: "system",
      usuarioId: null,
    });
  });

  it("registra cantidadAntes=0 cuando la fila de inventario no existía", async () => {
    const { movimiento } = await adjustStock("TEST-001", sucursalId, 25);

    expect(movimiento).toMatchObject({
      cantidadAntes: 0,
      delta: 25,
      cantidadDespues: 25,
    });
  });

  it("registra el actor y el usuario cuando se indican", async () => {
    const { movimiento } = await adjustStock("TEST-001", sucursalId, 5, {
      actor: "operador@ejemplo.com",
      origen: "AGENTE",
      motivo: "corrección por merma",
    });

    expect(movimiento.actor).toBe("operador@ejemplo.com");
    expect(movimiento.origen).toBe("AGENTE");
    expect(movimiento.motivo).toBe("corrección por merma");
  });

  it("no deja asiento si el ajuste falla (fail-closed)", async () => {
    await expect(adjustStock("NO-EXISTE", sucursalId, 5)).rejects.toThrow(
      AppError,
    );
    expect(await prisma.movimientoInventario.count()).toBe(0);
  });

  // ── Concurrencia (R7) ──────────────────────────────────────────────────────

  it("modo legacy: sin version sobrescribe, pero deja asiento e incrementa version", async () => {
    const inicial = await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100 },
    });
    expect(inicial.version).toBe(0);

    const { inventario } = await adjustStock("TEST-001", sucursalId, 60);

    expect(inventario.cantidad).toBe(60);
    expect(inventario.version).toBe(1);
    expect(await prisma.movimientoInventario.count()).toBe(1);
  });

  it("lanza 409 si la version enviada está obsoleta", async () => {
    const fila = await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100, version: 3 },
    });

    // Alguien más escribe: la version pasa a 4.
    await adjustStock("TEST-001", sucursalId, 90, { version: fila.version });

    // El segundo cliente sigue creyendo que está en la 3.
    await expect(
      adjustStock("TEST-001", sucursalId, 50, { version: 3 }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // El valor del primer escritor sobrevive y no hay asiento del fallido.
    const actual = await prisma.inventario.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(actual.cantidad).toBe(90);
    expect(await prisma.movimientoInventario.count()).toBe(1);
  });

  it("acepta el ajuste si la version enviada coincide", async () => {
    const fila = await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100, version: 7 },
    });

    const { inventario } = await adjustStock("TEST-001", sucursalId, 42, {
      version: 7,
    });

    expect(inventario.cantidad).toBe(42);
    expect(inventario.version).toBe(8);
    expect(fila.version).toBe(7);
  });

  it("dos ajustes concurrentes con la misma version: uno gana, el otro recibe 409", async () => {
    await prisma.inventario.create({
      data: { sucursalId, productoId, cantidad: 100, version: 0 },
    });

    // Ambos parten de la misma version leída, como dos operadores con la pantalla
    // abierta a la vez. Promise.allSettled para que el rechazo no aborte al otro.
    const [a, b] = await Promise.allSettled([
      adjustStock("TEST-001", sucursalId, 10, { version: 0 }),
      adjustStock("TEST-001", sucursalId, 20, { version: 0 }),
    ]);

    const cumplidos = [a, b].filter((r) => r.status === "fulfilled");
    const rechazados = [a, b].filter((r) => r.status === "rejected");

    expect(cumplidos).toHaveLength(1);
    expect(rechazados).toHaveLength(1);
    expect((rechazados[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
    });

    // Exactamente un asiento: el del ganador. El perdedor revirtió entero.
    expect(await prisma.movimientoInventario.count()).toBe(1);

    const final = await prisma.inventario.findUniqueOrThrow({
      where: { sucursalId_productoId: { sucursalId, productoId } },
    });
    expect(final.version).toBe(1);
    expect([10, 20]).toContain(final.cantidad);
  });

  // P2002 (dos procesos creando la misma fila a la vez) queda documentado sin
  // test: reproducirlo requiere solapar dos transacciones en el instante exacto
  // entre el findUnique y el create, lo que en una BD local resulta inestable.
  // El mapeo a 409 está en inventory.service.ts; el camino de conflicto sí está
  // cubierto por el test de version obsoleta.
  it.todo("P2002 en creación concurrente de la misma fila mapea a 409");
});

// ─────────────────────────────────────────────────────────────────────────────
// processVenta — control de concurrencia
//
// El defecto que motiva este bloque: `processVenta` descontaba `cantidad` con un
// `update` normal y NO tocaba `version`. Consecuencias, las dos silenciosas:
//
//   · Una venta era invisible para el bloqueo optimista de `adjustStock`. Un
//     operador leía la versión 3, entraba una venta, y su ajuste con versión 3
//     seguía encajando: pisaba la venta sin error ninguno.
//   · Entre leer el stock y escribirlo no se comprobaba nada, así que dos ventas
//     simultáneas podían descontar sobre la misma lectura.
//
// Todo lo de aquí abajo fallaba antes del arreglo salvo las dos primeras.
// ─────────────────────────────────────────────────────────────────────────────
describe("processVenta — stock, versión y ledger", () => {
  /** Deja la celda (sucursal, producto) con una cantidad y versión conocidas. */
  const sembrarStock = (cantidad: number, version = 0) =>
    prisma.inventario.create({
      data: { sucursalId, productoId, cantidad, version },
    });

  it("descuenta la cantidad vendida", async () => {
    await sembrarStock(100);

    await processVenta("TEST-001", 30, sucursalId);

    const fila = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    expect(fila.cantidad).toBe(70);
  });

  it("incrementa la versión exactamente en 1", async () => {
    await sembrarStock(100, 5);

    await processVenta("TEST-001", 10, sucursalId);

    const fila = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    expect(fila.version).toBe(6);
  });

  it("deja un asiento VENTA con antes/delta/después coherentes", async () => {
    await sembrarStock(100);

    await processVenta("TEST-001", 12, sucursalId);

    const asientos = await prisma.movimientoInventario.findMany({
      where: { sucursalId, productoId },
    });
    expect(asientos).toHaveLength(1);
    expect(asientos[0]).toMatchObject({
      tipo: "VENTA",
      cantidadAntes: 100,
      delta: -12,
      cantidadDespues: 88,
    });
    // El asiento cuadra por sí solo: antes + delta == después.
    expect(asientos[0].cantidadAntes + asientos[0].delta).toBe(
      asientos[0].cantidadDespues,
    );
  });

  it("con stock insuficiente no crea Venta ni asiento ni toca la versión", async () => {
    await sembrarStock(5, 2);

    await expect(processVenta("TEST-001", 50, sucursalId)).rejects.toThrow(
      AppError,
    );

    const [ventas, asientos, fila] = await Promise.all([
      prisma.venta.count(),
      prisma.movimientoInventario.count(),
      prisma.inventario.findFirstOrThrow({ where: { sucursalId, productoId } }),
    ]);
    expect(ventas).toBe(0);
    expect(asientos).toBe(0);
    expect(fila.cantidad).toBe(5);
    expect(fila.version).toBe(2);
  });

  it("lanza 404 si el SKU no existe, sin efectos", async () => {
    await sembrarStock(100);

    await expect(processVenta("NO-EXISTE", 1, sucursalId)).rejects.toMatchObject(
      { statusCode: 404 },
    );
    expect(await prisma.venta.count()).toBe(0);
  });

  // ── El caso que el defecto permitía ────────────────────────────────────────
  it("un ajuste con la versión de ANTES de la venta recibe 409 y no la pisa", async () => {
    await sembrarStock(100, 0);

    // El operador abre la pantalla de ajuste y lee la versión 0.
    const versionLeida = 0;

    // Mientras tanto entra una venta de 40 unidades.
    await processVenta("TEST-001", 40, sucursalId);

    // Ahora el operador guarda "100 unidades" con la versión que leyó.
    // Antes del arreglo esto pasaba y dejaba la fila en 100: la venta se perdía.
    await expect(
      adjustStock("TEST-001", sucursalId, 100, { version: versionLeida }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const fila = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    expect(fila.cantidad).toBe(60); // la venta sigue aplicada
    expect(fila.version).toBe(1);
  });

  it("un ajuste con la versión posterior a la venta sí se aplica", async () => {
    await sembrarStock(100, 0);
    await processVenta("TEST-001", 40, sucursalId);

    const actual = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    const { inventario } = await adjustStock("TEST-001", sucursalId, 75, {
      version: actual.version,
    });

    expect(inventario.cantidad).toBe(75);
    expect(inventario.version).toBe(2);
  });

  it("dos ventas simultáneas: ambas se aplican o una recibe 409, nunca se pierde stock", async () => {
    await sembrarStock(100, 0);

    const resultados = await Promise.allSettled([
      processVenta("TEST-001", 30, sucursalId),
      processVenta("TEST-001", 20, sucursalId),
    ]);

    const oks = resultados.filter((r) => r.status === "fulfilled").length;
    const conflictos = resultados.filter(
      (r) =>
        r.status === "rejected" &&
        (r.reason as AppError).statusCode === 409,
    ).length;
    expect(oks + conflictos).toBe(2);
    expect(oks).toBeGreaterThanOrEqual(1);

    const [fila, ventas, asientos] = await Promise.all([
      prisma.inventario.findFirstOrThrow({ where: { sucursalId, productoId } }),
      prisma.venta.findMany(),
      prisma.movimientoInventario.findMany(),
    ]);

    // Lo esencial: el stock refleja EXACTAMENTE las ventas que se registraron.
    // Si una venta se hubiera perdido, esta suma no cuadraría.
    const vendido = ventas.reduce((a, v) => a + v.cantidad, 0);
    expect(fila.cantidad).toBe(100 - vendido);
    expect(ventas).toHaveLength(oks);
    expect(asientos).toHaveLength(oks);
    expect(fila.version).toBe(oks);
  });

  it("venta y ajuste simultáneos: el que pierde da 409 y el stock queda explicado por el ledger", async () => {
    await sembrarStock(100, 0);

    const resultados = await Promise.allSettled([
      processVenta("TEST-001", 25, sucursalId),
      adjustStock("TEST-001", sucursalId, 80, { version: 0 }),
    ]);

    const fallos = resultados.filter((r) => r.status === "rejected");
    for (const f of fallos) {
      expect((f.reason as AppError).statusCode).toBe(409);
    }

    // Se aplicó al menos uno, y el ledger explica el stock resultante.
    const [fila, asientos] = await Promise.all([
      prisma.inventario.findFirstOrThrow({ where: { sucursalId, productoId } }),
      prisma.movimientoInventario.findMany({ orderBy: { id: "asc" } }),
    ]);
    expect(asientos.length).toBeGreaterThanOrEqual(1);

    // La cadena de asientos, en orden de inserción, termina en el stock real.
    let saldo = 100;
    for (const a of asientos) {
      expect(a.cantidadAntes).toBe(saldo);
      saldo = a.cantidadDespues;
    }
    expect(saldo).toBe(fila.cantidad);
    expect(fila.version).toBe(asientos.length);
  });

  it("nunca deja stock negativo, ni vendiendo justo el total disponible", async () => {
    await sembrarStock(7);

    await processVenta("TEST-001", 7, sucursalId);

    const fila = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    expect(fila.cantidad).toBe(0);
    await expect(processVenta("TEST-001", 1, sucursalId)).rejects.toThrow(
      AppError,
    );
    const despues = await prisma.inventario.findFirstOrThrow({
      where: { sucursalId, productoId },
    });
    expect(despues.cantidad).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// processVenta — elección de sucursal cuando la venta no indica ninguna
//
// La política es la de siempre: "la primera con stock suficiente". Lo que no
// existía era una definición de "primera". El array salía en el orden que
// devolviera PostgreSQL, que no está garantizado y cambia con el plan de acceso
// y con la posición física de las filas —cada UPDATE de stock mueve una fila—.
//
// Ahora se ordena por `sucursalId` ascendente, así que la regla es enunciable:
// se vende desde la sede de MENOR id que tenga stock suficiente.
//
// Las filas de inventario de estas pruebas se crean a propósito EN ORDEN
// INVERSO al de las sucursales: si el `orderBy` desapareciera, el array llegaría
// en orden de inserción y estas pruebas fallarían.
// ─────────────────────────────────────────────────────────────────────────────
describe("processVenta — sucursal por defecto", () => {
  let sedeBaja: number;
  let sedeMedia: number;
  let sedeAlta: number;

  /** Tres sucursales con ids crecientes, creadas en orden. */
  const crearTresSedes = async () => {
    const a = await prisma.sucursal.create({
      data: { codigo: "TEST-B1", nombre: "Sede menor id" },
    });
    const b = await prisma.sucursal.create({
      data: { codigo: "TEST-B2", nombre: "Sede intermedia" },
    });
    const c = await prisma.sucursal.create({
      data: { codigo: "TEST-B3", nombre: "Sede mayor id" },
    });
    sedeBaja = a.id;
    sedeMedia = b.id;
    sedeAlta = c.id;
    expect(sedeBaja).toBeLessThan(sedeMedia);
    expect(sedeMedia).toBeLessThan(sedeAlta);
  };

  /**
   * Inserta el stock EN ORDEN INVERSO al de los ids de sucursal. Es lo que hace
   * que la prueba distinga entre "ordenado" y "orden de inserción".
   */
  const sembrarInverso = async (
    cantidadAlta: number,
    cantidadMedia: number,
    cantidadBaja: number,
  ) => {
    await prisma.inventario.create({
      data: { sucursalId: sedeAlta, productoId, cantidad: cantidadAlta },
    });
    await prisma.inventario.create({
      data: { sucursalId: sedeMedia, productoId, cantidad: cantidadMedia },
    });
    await prisma.inventario.create({
      data: { sucursalId: sedeBaja, productoId, cantidad: cantidadBaja },
    });
  };

  const stockDe = (sid: number) =>
    prisma.inventario.findFirstOrThrow({
      where: { sucursalId: sid, productoId },
    });

  beforeEach(crearTresSedes);

  it("con varias sedes válidas, elige la de MENOR id", async () => {
    await sembrarInverso(500, 500, 500);

    const { stockTarget } = await processVenta("TEST-001", 10);

    expect(stockTarget.sucursalId).toBe(sedeBaja);
  });

  it("si la de menor id no tiene suficiente, pasa a la siguiente por orden", async () => {
    // La sede menor tiene 3 unidades y se piden 10.
    await sembrarInverso(500, 500, 3);

    const { stockTarget } = await processVenta("TEST-001", 10);

    expect(stockTarget.sucursalId).toBe(sedeMedia);
  });

  it("si solo la de mayor id tiene suficiente, la elige a ella", async () => {
    await sembrarInverso(500, 1, 3);

    const { stockTarget } = await processVenta("TEST-001", 10);

    expect(stockTarget.sucursalId).toBe(sedeAlta);
  });

  it("no toca el stock ni la versión de las sedes no elegidas", async () => {
    await sembrarInverso(500, 500, 500);

    await processVenta("TEST-001", 10);

    const [baja, media, alta] = await Promise.all([
      stockDe(sedeBaja),
      stockDe(sedeMedia),
      stockDe(sedeAlta),
    ]);
    expect(baja.cantidad).toBe(490);
    expect(baja.version).toBe(1);
    // Las otras dos quedan exactamente como estaban.
    expect(media.cantidad).toBe(500);
    expect(media.version).toBe(0);
    expect(alta.cantidad).toBe(500);
    expect(alta.version).toBe(0);
  });

  it("cuando SÍ se indica sucursal, se respeta esa y no la de menor id", async () => {
    await sembrarInverso(500, 500, 500);

    const { stockTarget } = await processVenta("TEST-001", 10, sedeAlta);

    expect(stockTarget.sucursalId).toBe(sedeAlta);
    expect((await stockDe(sedeAlta)).cantidad).toBe(490);
    expect((await stockDe(sedeBaja)).cantidad).toBe(500);
  });

  it("la venta y el asiento se registran contra la sede elegida", async () => {
    await sembrarInverso(500, 500, 500);

    await processVenta("TEST-001", 10);

    const ventas = await prisma.venta.findMany();
    const asientos = await prisma.movimientoInventario.findMany();
    expect(ventas).toHaveLength(1);
    expect(ventas[0].sucursalId).toBe(sedeBaja);
    expect(asientos).toHaveLength(1);
    expect(asientos[0]).toMatchObject({
      sucursalId: sedeBaja,
      tipo: "VENTA",
      cantidadAntes: 500,
      delta: -10,
      cantidadDespues: 490,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Bloque 1A — cimientos: disponible, snapshot de costo y campos del ledger
// ─────────────────────────────────────────────────────────────────────────────
describe("processVenta — disponible, costo y ledger", () => {
  const sembrar = (
    cantidad: number,
    extra: { reservada?: number; cuarentena?: number; enTransito?: number } = {},
  ) =>
    prisma.inventario.create({
      data: { sucursalId, productoId, cantidad, ...extra },
    });

  it("guarda el costo unitario VIGENTE en el momento de la venta", async () => {
    await sembrar(100);

    await processVenta("TEST-001", 5, sucursalId);

    const venta = await prisma.venta.findFirstOrThrow();
    // El producto de las pruebas tiene costo 8.
    expect(venta.costoUnitario).toBe(8);
    expect(venta.precioUnitario).toBe(10);
  });

  it("el costo de una venta NO cambia si luego cambia el costo del producto", async () => {
    await sembrar(100);
    await processVenta("TEST-001", 5, sucursalId);

    // El catálogo sube el costo después de la venta.
    await prisma.producto.update({
      where: { id: productoId },
      data: { costo: 99 },
    });

    const venta = await prisma.venta.findFirstOrThrow();
    // Este es el bloqueo que impedía una cifra financiera creíble: antes el
    // costo histórico se leía del producto y cambiaba con él.
    expect(venta.costoUnitario).toBe(8);
  });

  it("no permite vender unidades RESERVADAS", async () => {
    // 100 físicas, 95 comprometidas: solo 5 son vendibles.
    await sembrar(100, { reservada: 95 });

    await expect(processVenta("TEST-001", 10, sucursalId)).rejects.toMatchObject(
      { statusCode: 400 },
    );

    const fila = await prisma.inventario.findFirstOrThrow();
    expect(fila.cantidad).toBe(100);
    expect(await prisma.venta.count()).toBe(0);
  });

  it("no permite vender unidades en CUARENTENA", async () => {
    await sembrar(100, { cuarentena: 95 });

    await expect(processVenta("TEST-001", 10, sucursalId)).rejects.toMatchObject(
      { statusCode: 400 },
    );
    expect(await prisma.venta.count()).toBe(0);
  });

  it("sí vende hasta el límite de lo disponible", async () => {
    // disponible = 100 - 60 - 30 = 10
    await sembrar(100, { reservada: 60, cuarentena: 30 });

    await processVenta("TEST-001", 10, sucursalId);

    const fila = await prisma.inventario.findFirstOrThrow();
    expect(fila.cantidad).toBe(90);
    expect(fila.reservada).toBe(60);
    expect(fila.cuarentena).toBe(30);
    // Una unidad más ya no cabe.
    await expect(processVenta("TEST-001", 1, sucursalId)).rejects.toMatchObject(
      { statusCode: 400 },
    );
  });

  it("`enTransito` NO cuenta como disponible: no se vende lo que aún viaja", async () => {
    await sembrar(5, { enTransito: 500 });

    await expect(processVenta("TEST-001", 100, sucursalId)).rejects.toMatchObject(
      { statusCode: 400 },
    );
    expect(await prisma.venta.count()).toBe(0);
  });

  it("al elegir sucursal por defecto, descarta las que no tienen DISPONIBLE", async () => {
    const otra = await prisma.sucursal.create({
      data: { codigo: "TEST-C2", nombre: "Segunda sede" },
    });
    // La de menor id tiene 100 físicas pero todas reservadas.
    await sembrar(100, { reservada: 100 });
    await prisma.inventario.create({
      data: { sucursalId: otra.id, productoId, cantidad: 50 },
    });

    const { stockTarget } = await processVenta("TEST-001", 10);

    expect(stockTarget.sucursalId).toBe(otra.id);
  });

  it("el asiento lleva campoAfectado 'cantidad' y apunta a la venta", async () => {
    await sembrar(100);

    await processVenta("TEST-001", 7, sucursalId);

    const venta = await prisma.venta.findFirstOrThrow();
    const asiento = await prisma.movimientoInventario.findFirstOrThrow();
    expect(asiento.campoAfectado).toBe("cantidad");
    expect(asiento.entidadTipo).toBe("VENTA");
    expect(asiento.entidadId).toBe(venta.id);
  });

  it("los estados de stock arrancan en cero", async () => {
    const fila = await sembrar(10);
    expect(fila.reservada).toBe(0);
    expect(fila.enTransito).toBe(0);
    expect(fila.cuarentena).toBe(0);
  });
});

describe("invariantes de stock — impuestos por la base", () => {
  // Estas comprobaciones no van contra el servicio sino contra PostgreSQL: son
  // restricciones CHECK, así que ninguna ruta de escritura puede saltárselas,
  // ni un seed ni una consulta a mano.
  const crear = (data: Record<string, number>) =>
    prisma.inventario.create({
      data: { sucursalId, productoId, ...data } as never,
    });

  it("rechaza cantidad negativa", async () => {
    await expect(crear({ cantidad: -1 })).rejects.toThrow();
  });

  it("rechaza reservada negativa", async () => {
    await expect(crear({ cantidad: 10, reservada: -1 })).rejects.toThrow();
  });

  it("rechaza enTransito negativa", async () => {
    await expect(crear({ cantidad: 10, enTransito: -1 })).rejects.toThrow();
  });

  it("rechaza cuarentena negativa", async () => {
    await expect(crear({ cantidad: 10, cuarentena: -1 })).rejects.toThrow();
  });

  it("rechaza que reservada + cuarentena supere la cantidad física", async () => {
    // 10 físicas, pero 6 + 5 = 11 comprometidas: dejaría disponible en -1.
    await expect(
      crear({ cantidad: 10, reservada: 6, cuarentena: 5 }),
    ).rejects.toThrow();
  });

  it("acepta el caso límite: reservada + cuarentena == cantidad", async () => {
    const fila = await crear({ cantidad: 10, reservada: 6, cuarentena: 4 });
    expect(fila.cantidad).toBe(10);
  });

  it("rechaza un campoAfectado que no sea uno de los cuatro", async () => {
    await expect(
      prisma.movimientoInventario.create({
        data: {
          productoId,
          sucursalId,
          tipo: "AJUSTE",
          cantidadAntes: 0,
          delta: 0,
          cantidadDespues: 0,
          motivo: "prueba",
          actor: "test",
          campoAfectado: "inventado",
        },
      }),
    ).rejects.toThrow();
  });

  it("acepta los cuatro campos válidos", async () => {
    for (const campo of ["cantidad", "reservada", "enTransito", "cuarentena"]) {
      const m = await prisma.movimientoInventario.create({
        data: {
          productoId,
          sucursalId,
          tipo: "AJUSTE",
          cantidadAntes: 0,
          delta: 0,
          cantidadDespues: 0,
          motivo: "prueba",
          actor: "test",
          campoAfectado: campo,
        },
      });
      expect(m.campoAfectado).toBe(campo);
    }
  });
});
