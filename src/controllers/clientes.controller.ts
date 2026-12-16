import { Request, Response, NextFunction } from "express";
import { TipoCliente } from "@prisma/client";
import { AppError } from "../utils/errors";
import {
  listClientes,
  createCliente,
  updateCliente,
  deleteCliente,
  getClienteVentas,
  TIPOS_CLIENTE,
  ClienteInput,
} from "../services/clientes.service";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const parseTipo = (raw: unknown): TipoCliente | undefined => {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw).toUpperCase();
  if (!TIPOS_CLIENTE.includes(value as TipoCliente)) {
    throw new AppError(
      400,
      `"tipo" debe ser uno de: ${TIPOS_CLIENTE.join(", ")}`,
    );
  }
  return value as TipoCliente;
};

// Valida y normaliza el cuerpo para crear/actualizar un cliente.
const parseClienteBody = (body: Record<string, unknown>): ClienteInput => {
  const nombre = typeof body.nombre === "string" ? body.nombre.trim() : "";
  if (!nombre) {
    throw new AppError(400, 'El campo "nombre" es obligatorio');
  }

  const email = body.email ? String(body.email).trim() : null;
  if (email && !EMAIL_RE.test(email)) {
    throw new AppError(400, '"email" no tiene un formato válido');
  }

  const telefono = body.telefono ? String(body.telefono).trim() : null;
  const notas = body.notas ? String(body.notas).trim().slice(0, 500) : null;

  return {
    nombre,
    telefono,
    email,
    notas,
    tipo: parseTipo(body.tipo),
    sucursalPreferidaId: parseSedePreferida(body),
  };
};

/**
 * Tres respuestas posibles, y las tres significan cosas distintas:
 *   · la clave no viene       → undefined → no se toca el territorio
 *   · viene vacía o null      → null      → se borra a propósito
 *   · viene con un número     → ese id    → se asigna
 *
 * Que exista la sede se comprueba en el servicio, contra la base. Aquí solo se
 * valida la forma, para que un "abc" devuelva 400 en vez de reventar en 500.
 */
const parseSedePreferida = (
  body: Record<string, unknown>,
): number | null | undefined => {
  if (!("sucursalPreferidaId" in body)) return undefined;

  const raw = body.sucursalPreferidaId;
  if (raw === null || raw === "" || raw === undefined) return null;

  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new AppError(
      400,
      '"sucursalPreferidaId" debe ser el id numérico de una sucursal, o venir vacío',
    );
  }
  return n;
};

// GET /api/clientes?nombre=&tipo=&pagina=1&limite=10
export const getClientes = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const nombre = req.query.nombre
      ? String(req.query.nombre).trim()
      : undefined;
    const tipo = parseTipo(req.query.tipo);
    const pagina = Math.max(1, Number(req.query.pagina || 1));
    const limite = Math.min(50, Math.max(1, Number(req.query.limite || 10)));

    // ?sucursalPreferidaId=3 → los clientes de esa sede. Un valor no numérico
    // se ignora en vez de dar error: es un filtro, no un campo obligatorio.
    const sedeRaw = req.query.sucursalPreferidaId;
    const sede = sedeRaw !== undefined ? Number(sedeRaw) : undefined;
    const sucursalPreferidaId =
      sede !== undefined && Number.isInteger(sede) && sede > 0 ? sede : undefined;

    const { clientes, total } = await listClientes({
      nombre,
      tipo,
      sucursalPreferidaId,
      pagina,
      limite,
    });

    res.json({
      total,
      pagina,
      totalPaginas: Math.ceil(total / limite),
      data: clientes,
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/clientes
export const postCliente = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const data = parseClienteBody(req.body ?? {});
    const cliente = await createCliente(data);
    res.status(201).json({ mensaje: "✅ Cliente creado", cliente });
  } catch (err) {
    next(err);
  }
};

// PUT /api/clientes/:id
export const putCliente = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID de cliente inválido");

    const data = parseClienteBody(req.body ?? {});
    const cliente = await updateCliente(id, data);
    res.json({ mensaje: "✅ Cliente actualizado", cliente });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/clientes/:id
export const removeCliente = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID de cliente inválido");

    await deleteCliente(id);
    res.json({ mensaje: "✅ Cliente eliminado" });
  } catch (err) {
    next(err);
  }
};

// GET /api/clientes/:id/ventas
export const getVentasDeCliente = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID de cliente inválido");

    const ventas = await getClienteVentas(id);
    res.json({
      total: ventas.length,
      data: ventas.map((v) => ({
        id: v.id,
        sku: v.sku,
        nombre: v.nombre,
        sucursal: v.sucursal.nombre,
        cantidad: v.cantidad,
        precioUnitario: v.precioUnitario,
        total: v.total,
        createdAt: v.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
};
