import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import {
  createOrdenCompra,
  listCompras,
  recibirOrdenCompra,
} from "../services/compras.service";

// GET /api/compras?proveedorId=&sucursalId=
export const getCompras = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const proveedorId = req.query.proveedorId
      ? Number(req.query.proveedorId)
      : undefined;
    const sucursalId = req.query.sucursalId
      ? Number(req.query.sucursalId)
      : undefined;
    res.json({ data: await listCompras({ proveedorId, sucursalId }) });
  } catch (err) {
    next(err);
  }
};

// POST /api/compras  Body: { proveedorId, sucursalId, lineas:[{sku|productoId, cantidad, costoUnitario}] }
export const postCompra = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const b = req.body ?? {};
    const proveedorId = Number(b.proveedorId);
    const sucursalId = Number(b.sucursalId);
    if (isNaN(proveedorId) || isNaN(sucursalId)) {
      throw new AppError(400, "proveedorId y sucursalId son obligatorios");
    }
    const lineas = Array.isArray(b.lineas) ? b.lineas : [];
    const orden = await createOrdenCompra({ proveedorId, sucursalId, lineas });
    res.status(201).json({ mensaje: "✅ Orden de compra creada", orden });
  } catch (err) {
    next(err);
  }
};

// POST /api/compras/:id/recibir  → aplica entrada de stock
export const recibirCompra = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID inválido");
    const orden = await recibirOrdenCompra(id);
    res.json({ mensaje: "✅ Mercancía recibida, stock actualizado", orden });
  } catch (err) {
    next(err);
  }
};
