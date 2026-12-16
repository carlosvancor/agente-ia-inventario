import { prisma } from "../utils/prisma";
import { AppError } from "../utils/errors";

export interface ProveedorInput {
  nombre: string;
  contacto?: string | null;
  tipo?: string | null;
  notas?: string | null;
}

export const listProveedores = async (nombre?: string) => {
  return prisma.proveedor.findMany({
    where: nombre
      ? { nombre: { contains: nombre, mode: "insensitive" } }
      : undefined,
    orderBy: { nombre: "asc" },
  });
};

export const findProveedorById = async (id: number) => {
  const p = await prisma.proveedor.findUnique({ where: { id } });
  if (!p) throw new AppError(404, `Proveedor ${id} no encontrado`);
  return p;
};

export const createProveedor = async (d: ProveedorInput) =>
  prisma.proveedor.create({
    data: {
      nombre: d.nombre,
      contacto: d.contacto ?? null,
      tipo: d.tipo ?? null,
      notas: d.notas ?? null,
    },
  });

export const updateProveedor = async (id: number, d: ProveedorInput) => {
  await findProveedorById(id);
  return prisma.proveedor.update({
    where: { id },
    data: {
      nombre: d.nombre,
      contacto: d.contacto ?? null,
      tipo: d.tipo ?? null,
      notas: d.notas ?? null,
    },
  });
};

export const deleteProveedor = async (id: number) => {
  await findProveedorById(id);
  const ordenes = await prisma.ordenCompra.count({
    where: { proveedorId: id },
  });
  if (ordenes > 0) {
    throw new AppError(
      409,
      "No se puede eliminar: el proveedor tiene órdenes de compra registradas",
    );
  }
  await prisma.proveedor.delete({ where: { id } });
};
