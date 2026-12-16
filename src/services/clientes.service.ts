import { Prisma, TipoCliente } from "@prisma/client";
import { prisma } from "../utils/prisma";
import { AppError } from "../utils/errors";

export interface ClienteInput {
  nombre: string;
  telefono?: string | null;
  email?: string | null;
  tipo?: TipoCliente;
  notas?: string | null;
  /**
   * Sede habitual del cliente: su territorio.
   *
   * `null` lo borra a propósito; `undefined` significa "no venía en la petición,
   * no lo toques". La distinción importa: los demás campos se escriben con
   * `?? null`, así que un PUT que los omita los vacía. Aplicar eso al territorio
   * sería silencioso y destructivo —un cliente perdería su sede cada vez que
   * alguien editara su teléfono desde un formulario antiguo—, así que aquí sí se
   * distingue "ausente" de "null". Ver `updateCliente`.
   */
  sucursalPreferidaId?: number | null;
}

/**
 * Territorio que se devuelve junto al cliente. Ciudad y departamento se LEEN de
 * la sucursal; el cliente no guarda copia, para que no puedan contradecirse.
 */
const CON_SEDE = {
  sucursalPreferida: {
    select: {
      id: true,
      codigo: true,
      nombre: true,
      ciudad: true,
      departamento: true,
    },
  },
} as const;

export interface ListClientesParams {
  nombre?: string;
  tipo?: TipoCliente;
  /** Filtra por sede habitual. Es lo que permite "clientes de Medellín". */
  sucursalPreferidaId?: number;
  pagina: number;
  limite: number;
}

export const TIPOS_CLIENTE: TipoCliente[] = ["MAYORISTA", "MINORISTA", "OTRO"];

export const listClientes = async ({
  nombre,
  tipo,
  sucursalPreferidaId,
  pagina,
  limite,
}: ListClientesParams) => {
  const skip = (pagina - 1) * limite;

  const where: Prisma.ClienteWhereInput = {};
  if (nombre) where.nombre = { contains: nombre, mode: "insensitive" };
  if (tipo) where.tipo = tipo;
  if (sucursalPreferidaId !== undefined) {
    where.sucursalPreferidaId = sucursalPreferidaId;
  }

  const [clientes, total] = await Promise.all([
    prisma.cliente.findMany({
      where,
      skip,
      take: limite,
      orderBy: { createdAt: "desc" },
      include: CON_SEDE,
    }),
    prisma.cliente.count({ where }),
  ]);

  return { clientes, total };
};

export const findClienteById = async (id: number) => {
  const cliente = await prisma.cliente.findUnique({
    where: { id },
    include: CON_SEDE,
  });
  if (!cliente) throw new AppError(404, `Cliente ${id} no encontrado`);
  return cliente;
};

/** Comprueba que la sede exista antes de enlazarla. Un id inventado sería 500. */
const validarSede = async (id: number | null | undefined) => {
  if (id === null || id === undefined) return;
  const sede = await prisma.sucursal.findUnique({ where: { id } });
  if (!sede) throw new AppError(404, `Sucursal ${id} no encontrada`);
};

export const createCliente = async (data: ClienteInput) => {
  await validarSede(data.sucursalPreferidaId);
  return prisma.cliente.create({
    data: {
      nombre: data.nombre,
      telefono: data.telefono ?? null,
      email: data.email ?? null,
      tipo: data.tipo ?? "OTRO",
      notas: data.notas ?? null,
      sucursalPreferidaId: data.sucursalPreferidaId ?? null,
    },
    include: CON_SEDE,
  });
};

export const updateCliente = async (id: number, data: ClienteInput) => {
  await findClienteById(id);
  await validarSede(data.sucursalPreferidaId);
  return prisma.cliente.update({
    where: { id },
    data: {
      nombre: data.nombre,
      telefono: data.telefono ?? null,
      email: data.email ?? null,
      tipo: data.tipo ?? "OTRO",
      notas: data.notas ?? null,
      // El único campo que NO se vacía al omitirlo: ver ClienteInput. Un cliente
      // no debe perder su territorio porque un formulario antiguo no lo mande.
      ...(data.sucursalPreferidaId !== undefined
        ? { sucursalPreferidaId: data.sucursalPreferidaId }
        : {}),
    },
    include: CON_SEDE,
  });
};

// Borrado directo (patrón del proyecto). La relación Venta.cliente usa
// onDelete: SetNull, así que las ventas del cliente se conservan y solo se
// desvinculan (el historial no se pierde).
export const deleteCliente = async (id: number) => {
  await findClienteById(id);
  await prisma.cliente.delete({ where: { id } });
};

export const getClienteVentas = async (id: number) => {
  await findClienteById(id);
  return prisma.venta.findMany({
    where: { clienteId: id },
    orderBy: { createdAt: "desc" },
    include: { sucursal: true },
  });
};
