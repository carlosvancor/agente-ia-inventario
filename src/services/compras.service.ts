import { Prisma, TipoMovimiento, OrigenMovimiento } from "@prisma/client";
import { prisma, TX_OPTS } from "../utils/prisma";
import { AppError } from "../utils/errors";

export interface LineaCompra {
  productoId?: number;
  sku?: string;
  cantidad: number;
  costoUnitario: number;
}

export interface OrdenInput {
  proveedorId: number;
  sucursalId: number;
  lineas: LineaCompra[];
}

export const createOrdenCompra = async (data: OrdenInput) => {
  if (!Array.isArray(data.lineas) || data.lineas.length === 0) {
    throw new AppError(400, "La orden debe tener al menos una línea");
  }

  const detalles: {
    productoId: number;
    cantidad: number;
    costoUnitario: number;
  }[] = [];
  let total = 0;

  for (const l of data.lineas) {
    if (!l.cantidad || l.cantidad <= 0)
      throw new AppError(400, "Cantidad inválida en una línea");
    if (l.costoUnitario == null || l.costoUnitario < 0)
      throw new AppError(400, "Costo unitario inválido");

    let productoId = l.productoId;
    if (!productoId && l.sku) {
      // findFirst y no findUnique: desde FC-B el SKU es unico POR ORGANIZACION
      // (@@unique([organizationId, sku])), asi que ya no identifica una fila por
      // si solo. La extension de tenancy anade el filtro de organizacion.
      const p = await prisma.producto.findFirst({
        where: { sku: l.sku.trim() },
      });
      if (!p)
        throw new AppError(404, `Producto con SKU "${l.sku}" no encontrado`);
      productoId = p.id;
    }
    if (!productoId)
      throw new AppError(400, "Cada línea requiere productoId o sku");

    detalles.push({
      productoId,
      cantidad: l.cantidad,
      costoUnitario: l.costoUnitario,
    });
    total += l.cantidad * l.costoUnitario;
  }

  const [prov, suc] = await Promise.all([
    prisma.proveedor.findUnique({ where: { id: data.proveedorId } }),
    prisma.sucursal.findUnique({ where: { id: data.sucursalId } }),
  ]);
  if (!prov) throw new AppError(404, "Proveedor no encontrado");
  if (!suc) throw new AppError(404, "Sucursal no encontrada");

  return prisma.ordenCompra.create({
    data: {
      proveedorId: data.proveedorId,
      sucursalId: data.sucursalId,
      total: +total.toFixed(2),
      detalles: { create: detalles },
    },
    include: { detalles: true, proveedor: true, sucursal: true },
  });
};

export const listCompras = async (filtros: {
  proveedorId?: number;
  sucursalId?: number;
}) => {
  const ordenes = await prisma.ordenCompra.findMany({
    where: { proveedorId: filtros.proveedorId, sucursalId: filtros.sucursalId },
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { proveedor: true, sucursal: true, detalles: true },
  });
  return ordenes.map((o) => ({
    id: o.id,
    proveedor: o.proveedor.nombre,
    sucursal: o.sucursal.nombre,
    estado: o.estado,
    total: o.total,
    lineas: o.detalles.length,
    createdAt: o.createdAt,
    recibidaEn: o.recibidaEn,
  }));
};

/**
 * Mensaje del 409 de recepción concurrente. Se enuncia aparte para que la
 * respuesta sea la misma venga de la rama de actualización o de la de creación.
 */
const CONFLICTO_RECEPCION =
  "El stock cambió mientras se recibía la orden. Vuelve a intentarlo.";

/** Quién confirma la recepción. Solo alimenta los asientos del ledger. */
export interface RecibirOrdenOptions {
  usuarioId?: number;
  actor?: string;
  origen?: OrigenMovimiento;
}

// Confirma recepción: aumenta stock (entrada) en la sucursal de la orden,
// dentro de una transacción. Idempotente por estado (no recibe dos veces).
// Cada línea deja su asiento de tipo COMPRA en el ledger.
export const recibirOrdenCompra = async (
  id: number,
  opts: RecibirOrdenOptions = {},
) => {
  const orden = await prisma.ordenCompra.findUnique({
    where: { id },
    include: { detalles: true },
  });
  if (!orden) throw new AppError(404, `Orden ${id} no encontrada`);
  if (orden.estado === "RECIBIDA")
    throw new AppError(409, "La orden ya fue recibida");
  if (orden.estado === "CANCELADA")
    throw new AppError(409, "La orden está cancelada");

  return prisma.$transaction(async (tx) => {
    for (const d of orden.detalles) {
      // Se lee ANTES de sumar: el asiento necesita `cantidadAntes`, y un upsert
      // con `increment` no lo devuelve. Una fila inexistente cuenta como 0, que
      // es justo lo que hay que registrar cuando la sede recibe un producto por
      // primera vez.
      const previo = await tx.inventario.findUnique({
        where: {
          sucursalId_productoId: {
            sucursalId: orden.sucursalId,
            productoId: d.productoId,
          },
        },
        select: { id: true, cantidad: true, version: true },
      });
      const cantidadAntes = previo?.cantidad ?? 0;

      // ── Bloqueo optimista, igual que en venta y ajuste ──────────────────────
      //
      // Antes esto era un `upsert` con `increment` que NO tocaba `version`. Una
      // recepción sumaba stock sin dejar rastro para el bloqueo optimista: un
      // operador con la pantalla de ajuste abierta leía la versión 3, entraba
      // mercancía, y su ajuste con versión 3 seguía encajando y pisaba la
      // recepción. Es el mismo defecto que ya se corrigió en `processVenta`.
      //
      // Sumar no puede dejar stock negativo, así que aquí el riesgo no era
      // perder unidades sino volver invisible el movimiento. Aun así la
      // corrección es la misma, para que las tres escrituras sobre `Inventario`
      // se comporten igual.
      if (previo) {
        const { count } = await tx.inventario.updateMany({
          where: { id: previo.id, version: previo.version },
          data: {
            cantidad: { increment: d.cantidad },
            version: { increment: 1 },
          },
        });
        if (count === 0) throw new AppError(409, CONFLICTO_RECEPCION);
      } else {
        // La celda no existía: es la primera vez que esta sede recibe el
        // producto. Un P2002 aquí significa que otra transacción la creó entre
        // nuestra lectura y este insert — conflicto de concurrencia, no error
        // del cliente.
        try {
          await tx.inventario.create({
            data: {
              sucursalId: orden.sucursalId,
              productoId: d.productoId,
              cantidad: d.cantidad,
            },
          });
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === "P2002"
          ) {
            throw new AppError(409, CONFLICTO_RECEPCION);
          }
          throw err;
        }
      }

      // Asiento de entrada, en la misma transacción que el aumento de stock.
      // Sin él, recibir una orden movía inventario sin dejar rastro y el ledger
      // no podía explicar de dónde salían esas unidades.
      await tx.movimientoInventario.create({
        data: {
          productoId: d.productoId,
          sucursalId: orden.sucursalId,
          tipo: TipoMovimiento.COMPRA,
          cantidadAntes,
          delta: d.cantidad,
          cantidadDespues: cantidadAntes + d.cantidad,
          // Mueve stock físico: cuenta para la reconciliación de `cantidad`.
          campoAfectado: "cantidad",
          // Vínculo con el documento que lo originó.
          entidadTipo: "COMPRA",
          entidadId: orden.id,
          motivo: `recepción de orden de compra ${orden.id}`,
          usuarioId: opts.usuarioId ?? null,
          actor: opts.actor ?? "system",
          origen: opts.origen ?? OrigenMovimiento.API,
        },
      });
    }
    return tx.ordenCompra.update({
      where: { id },
      data: { estado: "RECIBIDA", recibidaEn: new Date() },
      include: { detalles: true, proveedor: true, sucursal: true },
    });
  }, TX_OPTS);
};
