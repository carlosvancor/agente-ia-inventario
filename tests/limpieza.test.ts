import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  limpiarDatasetComercial,
  SECUENCIAS_DATASET,
} from "../scripts/lib/limpieza";
import { prisma } from "../src/utils/prisma";

/**
 * Pruebas de la limpieza previa a una regeneración.
 *
 * ── Por qué existen ──────────────────────────────────────────────────────────
 *
 * La limpieza NO borraba `Cliente`. Contra una base recién creada eso no se
 * notaba —0 clientes existentes + 200 creados = 200— y todos los ensayos
 * partían de una base recreada desde cero. La primera base poblada contra la
 * que se ejecutó fue la de DEMO, y terminó con 400 clientes: 200 duplicados,
 * sin territorio y sin una sola venta.
 *
 * El escenario que faltaba probar era exactamente ese: **regenerar sobre una
 * base que ya tiene datos**. Es lo que cubre este archivo, y por eso cada
 * prueba que importa siembra primero y limpia después.
 *
 * Corren contra `bot_inventario_test` (tests/setup.ts redirige la URL); jamás
 * contra la demo ni contra el ensayo.
 */

/** Deja la base con un dataset comercial pequeño pero completo. */
async function poblar(nClientes = 3) {
  const sucursal = await prisma.sucursal.create({
    data: {
      codigo: "TEST-01",
      nombre: "Sede de prueba",
      ciudad: "Ciudad",
      departamento: "Departamento",
    },
  });
  const producto = await prisma.producto.create({
    data: { sku: "LIMP-001", nombre: "Producto de prueba", precio: 10, costo: 6 },
  });
  const proveedor = await prisma.proveedor.create({
    data: { nombre: "Proveedor de prueba" },
  });

  await prisma.inventario.create({
    data: { sucursalId: sucursal.id, productoId: producto.id, cantidad: 50 },
  });

  const clientes = [];
  for (let i = 0; i < nClientes; i++) {
    clientes.push(
      await prisma.cliente.create({
        data: {
          nombre: `Cliente de prueba ${i + 1}`,
          sucursalPreferidaId: sucursal.id,
        },
      }),
    );
  }

  await prisma.venta.create({
    data: {
      productoId: producto.id,
      sucursalId: sucursal.id,
      clienteId: clientes[0].id,
      sku: producto.sku,
      nombre: producto.nombre,
      cantidad: 2,
      precioUnitario: 10,
      total: 20,
    },
  });

  await prisma.movimientoInventario.create({
    data: {
      productoId: producto.id,
      sucursalId: sucursal.id,
      tipo: "VENTA",
      cantidadAntes: 52,
      delta: -2,
      cantidadDespues: 50,
      motivo: "prueba",
      actor: "test",
    },
  });

  const orden = await prisma.ordenCompra.create({
    data: { proveedorId: proveedor.id, sucursalId: sucursal.id, total: 60 },
  });
  await prisma.detalleCompra.create({
    data: { ordenCompraId: orden.id, productoId: producto.id, cantidad: 10, costoUnitario: 6 },
  });

  return { sucursalId: sucursal.id, productoId: producto.id };
}

/** Un usuario asignado a una sucursal: debe sobrevivir a la limpieza. */
async function crearUsuarioEnSucursal(sucursalId: number) {
  const rol = await prisma.rol.upsert({
    where: { nombre: "ROL_PRUEBA" },
    update: {},
    create: { nombre: "ROL_PRUEBA" },
  });
  return prisma.usuario.create({
    data: {
      email: `usuario.prueba.${Date.now()}@ejemplo.local`,
      passwordHash: "no-es-un-hash-real",
      rolId: rol.id,
      sucursalId,
    },
  });
}

async function borrarTodo() {
  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.cliente.deleteMany();
  await prisma.usuario.deleteMany();
  await prisma.rol.deleteMany();
  await prisma.sucursal.deleteMany();
  await prisma.proveedor.deleteMany();
}

beforeEach(borrarTodo);

// Sin `$disconnect()`: los ficheros de prueba comparten el PrismaClient
// singleton y corren en el mismo proceso (fileParallelism: false). Desconectar
// aquí dejaría al siguiente fichero con el cliente cerrado. Prisma cierra solo
// al terminar el proceso.
afterAll(borrarTodo);

describe("limpiarDatasetComercial", () => {
  it("sobre una base VACÍA no falla y deja todo en cero", async () => {
    const r = await limpiarDatasetComercial(prisma);
    expect(Object.values(r).every((n) => n === 0)).toBe(true);
  });

  it("sobre una base POBLADA borra el dataset entero, clientes incluidos", async () => {
    await poblar(3);
    expect(await prisma.cliente.count()).toBe(3);

    const r = await limpiarDatasetComercial(prisma);

    // Este es el caso que produjo 400 clientes en la demo.
    expect(r.cliente).toBe(0);
    expect(r.producto).toBe(0);
    expect(r.sucursal).toBe(0);
    expect(r.inventario).toBe(0);
    expect(r.venta).toBe(0);
    expect(r.movimiento).toBe(0);
    expect(r.proveedor).toBe(0);
    expect(r.ordenCompra).toBe(0);
  });

  it("es idempotente: dos limpiezas seguidas dejan el mismo estado", async () => {
    await poblar(3);
    const a = await limpiarDatasetComercial(prisma);
    const b = await limpiarDatasetComercial(prisma);
    expect(b).toEqual(a);
  });

  it("no borra usuarios ni roles; solo desvincula la sucursal del usuario", async () => {
    const { sucursalId } = await poblar(1);
    const usuario = await crearUsuarioEnSucursal(sucursalId);
    expect(usuario.sucursalId).toBe(sucursalId);

    await limpiarDatasetComercial(prisma);

    const despues = await prisma.usuario.findUniqueOrThrow({
      where: { id: usuario.id },
    });
    expect(despues.sucursalId).toBeNull();
    expect(await prisma.usuario.count()).toBe(1);
    expect(await prisma.rol.count()).toBe(1);
  });

  it("reinicia las secuencias: los ids vuelven a empezar en 1", async () => {
    await poblar(3);
    const sucursalPrevia = await prisma.sucursal.findFirstOrThrow();
    expect(sucursalPrevia.id).toBeGreaterThanOrEqual(1);

    await limpiarDatasetComercial(prisma);

    // La sucursal es la que más importa: el dashboard y los escenarios de
    // rotación referencian los ids 1..15 y un desplazamiento los rompe en
    // silencio.
    const nueva = await prisma.sucursal.create({
      data: { codigo: "TEST-02", nombre: "Otra" },
    });
    expect(nueva.id).toBe(1);

    // Cliente_id_seq faltaba en la lista: sin reiniciarla, los clientes de una
    // regeneración empezarían en 201 en vez de en 1.
    const cliente = await prisma.cliente.create({ data: { nombre: "Nuevo" } });
    expect(cliente.id).toBe(1);
  });

  it("la lista de secuencias incluye Cliente_id_seq", () => {
    expect(SECUENCIAS_DATASET).toContain("Cliente_id_seq");
    expect(SECUENCIAS_DATASET).toContain("Sucursal_id_seq");
    expect(SECUENCIAS_DATASET).toContain("MovimientoInventario_id_seq");
  });
});

describe("regeneración repetida — el escenario que falló contra la demo", () => {
  /**
   * Simula lo que hacen los seeds: limpiar y crear N clientes. Antes, la
   * segunda vuelta acumulaba porque la limpieza no los borraba.
   */
  const regenerar = async (nClientes: number) => {
    await limpiarDatasetComercial(prisma);
    const sucursal = await prisma.sucursal.create({
      data: { codigo: "TEST-01", nombre: "Sede", ciudad: "C", departamento: "D" },
    });
    await prisma.cliente.createMany({
      data: Array.from({ length: nClientes }, (_, i) => ({
        nombre: `Cliente ${i + 1}`,
        sucursalPreferidaId: sucursal.id,
      })),
    });
  };

  it("dos regeneraciones seguidas NO acumulan clientes", async () => {
    await regenerar(200);
    expect(await prisma.cliente.count()).toBe(200);

    await regenerar(200);
    // Antes daba 400: 200 antiguos + 200 nuevos.
    expect(await prisma.cliente.count()).toBe(200);
  });

  it("tras regenerar, ningún cliente se queda sin sucursal preferida", async () => {
    await regenerar(200);
    await regenerar(200);
    expect(
      await prisma.cliente.count({ where: { sucursalPreferidaId: null } }),
    ).toBe(0);
  });

  it("partir de base vacía y de base poblada da el mismo número de clientes", async () => {
    await regenerar(200);
    const desdeVacia = await prisma.cliente.count();

    await regenerar(200); // ahora la base ya estaba poblada
    const desdePoblada = await prisma.cliente.count();

    expect(desdePoblada).toBe(desdeVacia);
  });

  it("los ids de cliente no se desplazan entre regeneraciones", async () => {
    await regenerar(5);
    const idsA = (
      await prisma.cliente.findMany({ select: { id: true }, orderBy: { id: "asc" } })
    ).map((c) => c.id);

    await regenerar(5);
    const idsB = (
      await prisma.cliente.findMany({ select: { id: true }, orderBy: { id: "asc" } })
    ).map((c) => c.id);

    expect(idsB).toEqual(idsA);
    expect(idsB[0]).toBe(1);
  });
});
