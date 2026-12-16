import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { adjustStock, processVenta } from "../src/services/inventory.service";
import {
  createOrdenCompra,
  recibirOrdenCompra,
} from "../src/services/compras.service";
import {
  CAMPOS_STOCK,
  continuidadRota,
  continuidadRotaPorFecha,
  descuadresPorCampo,
  erroresAritmetica,
  revisarLedger,
  tieneCampoAfectado,
} from "./lib/ledger-invariantes";

/**
 * Las invariantes del libro mayor, fijadas como pruebas.
 *
 * ── Qué defecto real evita esto ──────────────────────────────────────────────
 *
 * Dos, en realidad, y de naturaleza distinta.
 *
 * El primero es que un servicio de negocio mueva stock sin dejar asiento, o lo
 * deje mal. Contra eso van las pruebas de reconciliación: se ejercita el
 * escenario con los servicios de verdad —venta, ajuste, recepción de compra— y
 * después se comprueba que la suma de deltas explica exactamente el inventario.
 * Un `update` que se saltara el ledger rompería la suma en el acto.
 *
 * El segundo es más sutil y ya ocurrió: que alguien VALIDE mal. Una
 * comprobación escrita durante IA-2 tomaba como "último movimiento" el más
 * reciente por `createdAt` y comparaba su foto de saldo con el inventario. Dio
 * 15.974 celdas descuadradas en ensayo y 15.622 en demo. Ninguna lo estaba: el
 * seed escribe las ventas en orden de generación con fechas retroactivas, así
 * que el asiento más reciente por fecha no es el último escrito. Contra eso va
 * la prueba de contrato del final, que construye ese mismo escenario a pequeña
 * escala y demuestra cuál de los dos órdenes es el válido.
 *
 * ── Contra qué base corren ───────────────────────────────────────────────────
 *
 * Contra `*_test`, como el resto del suite. El dataset real de ensayo tiene
 * 225.000 celdas y las mismas consultas tardan unos seis segundos sobre él;
 * revisarlo es útil, pero no puede ser una prueba del suite normal, porque
 * fallaría en cualquier máquina que no lo tenga sembrado. Para eso está el
 * bloque opt-in del final.
 */

let sucursalId: number;
let sucursalDestinoId: number;
let productoId: number;
let proveedorId: number;
let sku: string;

async function limpiar() {
  // Traslado primero: sus FK a Producto y Sucursal son RESTRICT.
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.venta.deleteMany();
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

  const [suc, dest] = await Promise.all([
    prisma.sucursal.create({
      data: { codigo: "LEDG-1", nombre: "Sede de prueba" },
    }),
    prisma.sucursal.create({
      data: { codigo: "LEDG-2", nombre: "Sede secundaria" },
    }),
  ]);
  const producto = await prisma.producto.create({
    data: { sku: "LEDG-001", nombre: "Producto de prueba", precio: 10, costo: 6 },
  });
  const proveedor = await prisma.proveedor.create({
    data: { nombre: "Proveedor de prueba", tipo: "MAYORISTA" },
  });

  sucursalId = suc.id;
  sucursalDestinoId = dest.id;
  productoId = producto.id;
  proveedorId = proveedor.id;
  sku = producto.sku;
});

/** Ejercita los escritores de negocio: ajuste, venta y recepción de compra. */
async function moverStockConLosServicios() {
  await adjustStock(sku, sucursalId, 100);
  await processVenta(sku, 7, sucursalId);
  await processVenta(sku, 3, sucursalId);
  await adjustStock(sku, sucursalId, 80);

  const orden = await createOrdenCompra({
    proveedorId,
    sucursalId,
    lineas: [{ productoId, cantidad: 25, costoUnitario: 6 }],
  });
  await recibirOrdenCompra(orden.id);

  // Una segunda celda, para que la reconciliación no se pruebe sobre una sola.
  await adjustStock(sku, sucursalDestinoId, 40);
  await processVenta(sku, 5, sucursalDestinoId);
}

describe("invariantes del ledger tras operar con los servicios reales", () => {
  beforeEach(moverStockConLosServicios);

  // ── A. Reconciliación acumulada por campo ─────────────────────────────────
  for (const campo of CAMPOS_STOCK) {
    it(`SUM(delta) de "${campo}" explica el valor guardado en todas las celdas`, async () => {
      const conCampo = await tieneCampoAfectado(prisma);
      expect(await descuadresPorCampo(prisma, campo, conCampo)).toBe(0);
    });
  }

  it("cubre también las celdas sin ningún asiento del campo", async () => {
    // `reservada`, `cuarentena` y `enTransito` no los movió nadie: la suma de
    // sus deltas es cero y el valor guardado tiene que serlo también. Si la
    // comprobación excluyera las celdas sin asiento, un inventario tocado por
    // fuera del ledger pasaría inadvertido justo aquí.
    const celdas = await prisma.inventario.findMany({
      select: { reservada: true, cuarentena: true, enTransito: true },
    });
    expect(celdas.length).toBeGreaterThan(0);
    for (const c of celdas) {
      expect(c.reservada + c.cuarentena + c.enTransito).toBe(0);
    }
    const conCampo = await tieneCampoAfectado(prisma);
    expect(await descuadresPorCampo(prisma, "reservada", conCampo)).toBe(0);
  });

  // ── B. Aritmética interna ─────────────────────────────────────────────────
  it("cada asiento cumple cantidadAntes + delta = cantidadDespues", async () => {
    expect(await erroresAritmetica(prisma)).toBe(0);
  });

  // ── C. Continuidad de fotos en orden de inserción ─────────────────────────
  it("la cadena de fotos cierra ordenando por id", async () => {
    const conCampo = await tieneCampoAfectado(prisma);
    expect(await continuidadRota(prisma, conCampo)).toBe(0);
  });

  it("los servicios dejaron asientos que explican el stock final", async () => {
    const r = await revisarLedger(prisma);
    expect(r.movimientos).toBeGreaterThan(0);
    expect(r.celdas).toBeGreaterThan(0);
    // La base de test tiene el esquema completo: los cuatro campos.
    expect(r.campos).toEqual([...CAMPOS_STOCK]);
    for (const [, n] of Object.entries(r.descuadres)) expect(n).toBe(0);
    expect(r.aritmetica).toBe(0);
    expect(r.continuidadPorId).toBe(0);
  });
});

// ── D. Contrato: el orden válido es `id`, no `createdAt` ────────────────────

describe("contrato de orden: por qué la fecha no reconstruye la foto de saldo", () => {
  /**
   * Reproduce a pequeña escala lo que hace el seed: asientos correctos,
   * escritos en orden, pero con fechas de negocio retroactivas y desordenadas.
   *
   * Se insertan directamente y no a través de un servicio a propósito: ningún
   * servicio de negocio permite fechar un movimiento en el pasado, y es
   * exactamente esa forma —legítima— de sembrar historia la que hizo caer la
   * comprobación de IA-2.
   */
  beforeEach(async () => {
    await adjustStock(sku, sucursalId, 0);
    await prisma.movimientoInventario.deleteMany();

    const ayer = new Date(Date.now() - 86_400_000);
    const anteayer = new Date(Date.now() - 2 * 86_400_000);
    const haceUnaSemana = new Date(Date.now() - 7 * 86_400_000);

    // Saldo: 0 -> 50 -> 30 -> 90. Correcto en el orden en que se escribe.
    // Las fechas, en cambio, van a contrapelo: la última escrita es la más
    // antigua de las tres ventas/compras.
    await prisma.movimientoInventario.createMany({
      data: [
        {
          productoId, sucursalId, tipo: "COMPRA",
          cantidadAntes: 0, delta: 50, cantidadDespues: 50,
          motivo: "apertura", actor: "test", origen: "SEED",
          createdAt: haceUnaSemana, campoAfectado: "cantidad",
        },
        {
          productoId, sucursalId, tipo: "VENTA",
          cantidadAntes: 50, delta: -20, cantidadDespues: 30,
          motivo: "venta retroactiva", actor: "test", origen: "SEED",
          createdAt: ayer, campoAfectado: "cantidad",
        },
        {
          productoId, sucursalId, tipo: "COMPRA",
          cantidadAntes: 30, delta: 60, cantidadDespues: 90,
          motivo: "compra fechada antes que la venta", actor: "test",
          origen: "SEED", createdAt: anteayer, campoAfectado: "cantidad",
        },
      ],
    });

    await prisma.inventario.updateMany({
      where: { productoId, sucursalId },
      data: { cantidad: 90 },
    });
  });

  it("la reconciliación acumulada cuadra: el orden no altera la suma", async () => {
    const conCampo = await tieneCampoAfectado(prisma);
    expect(await descuadresPorCampo(prisma, "cantidad", conCampo)).toBe(0);
  });

  it("ordenando por id, la cadena de fotos cierra", async () => {
    const conCampo = await tieneCampoAfectado(prisma);
    expect(await continuidadRota(prisma, conCampo)).toBe(0);
  });

  it("ordenando por fecha, la cadena se rompe SIN que nada esté mal", async () => {
    // Este es el falso positivo, reproducido. El dataset es íntegro —lo dicen
    // las dos pruebas anteriores— y aun así el criterio por fecha lo denuncia.
    const conCampo = await tieneCampoAfectado(prisma);
    expect(await continuidadRotaPorFecha(prisma, conCampo)).toBeGreaterThan(0);
  });

  it("el último asiento por id coincide con el inventario, y el último por fecha no", async () => {
    const porId = await prisma.movimientoInventario.findFirst({
      where: { productoId, sucursalId },
      orderBy: { id: "desc" },
      select: { cantidadDespues: true },
    });
    const porFecha = await prisma.movimientoInventario.findFirst({
      where: { productoId, sucursalId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { cantidadDespues: true },
    });
    const celda = await prisma.inventario.findFirst({
      where: { productoId, sucursalId },
      select: { cantidad: true },
    });

    expect(porId?.cantidadDespues).toBe(celda?.cantidad);
    expect(porFecha?.cantidadDespues).not.toBe(celda?.cantidad);
  });

  it("el helper de invariantes no ordena por fecha descendente en ninguna parte", () => {
    // Guarda contra la reintroducción del patrón. Si alguien vuelve a escribir
    // un "último movimiento por fecha" dentro del helper, esto lo para.
    const fuente = readFileSync(
      new URL("./lib/ledger-invariantes.ts", import.meta.url),
      "utf8",
    );
    // Se mira solo el código, no los comentarios: la cabecera del helper habla
    // de `createdAt DESC` precisamente para advertir contra él.
    const codigo = fuente
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codigo).not.toMatch(/createdAt"?\s+desc/i);
    expect(codigo).not.toMatch(/ultimoMovimientoPorFecha/i);
  });
});

// ── Bloque opt-in: dataset real, solo lectura ───────────────────────────────

/**
 * Revisa un dataset de verdad (ensayo, demo) sin escribir una sola fila.
 *
 * Está apagado salvo que se le pase la URL en `LEDGER_DATASET_URL`, porque
 * depende de una base sembrada que no existe en todas las máquinas, y una
 * prueba que falla por falta de datos externos no dice nada útil.
 *
 *   LEDGER_DATASET_URL=... npx vitest run tests/ledger-invariantes.test.ts
 */
const URL_DATASET = process.env.LEDGER_DATASET_URL;

describe.skipIf(!URL_DATASET)("dataset real (opt-in, solo lectura)", () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: URL_DATASET! } } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("cumple las invariantes del ledger", async () => {
    const r = await revisarLedger(db);
    // Se imprime el volumen para que el resultado diga sobre qué se pronunció.
    // Solo conteos agregados: ninguna fila de negocio sale de aquí.
    console.log(
      `   celdas=${r.celdas} movimientos=${r.movimientos} ` +
        `campoAfectado=${r.conCampoAfectado ? "sí" : "no"} ` +
        `campos=[${r.campos.join(", ")}] ` +
        `descuadres=${JSON.stringify(r.descuadres)} ` +
        `aritmetica=${r.aritmetica} continuidadPorId=${r.continuidadPorId} ` +
        `continuidadPorFecha=${r.continuidadPorFecha}`,
    );
    expect(r.campos.length).toBeGreaterThan(0);
    for (const [, n] of Object.entries(r.descuadres)) expect(n).toBe(0);
    expect(r.aritmetica).toBe(0);
    expect(r.continuidadPorId).toBe(0);
  });
});
