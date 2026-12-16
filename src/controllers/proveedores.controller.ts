import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import {
  listProveedores,
  createProveedor,
  updateProveedor,
  deleteProveedor,
} from "../services/proveedores.service";

const parseBody = (body: Record<string, unknown>) => {
  const nombre = typeof body.nombre === "string" ? body.nombre.trim() : "";
  if (!nombre) throw new AppError(400, 'El campo "nombre" es obligatorio');
  return {
    nombre,
    contacto: body.contacto ? String(body.contacto).trim() : null,
    tipo: body.tipo ? String(body.tipo).trim() : null,
    notas: body.notas ? String(body.notas).trim().slice(0, 500) : null,
  };
};

export const getProveedores = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const nombre = req.query.nombre
      ? String(req.query.nombre).trim()
      : undefined;
    res.json({ data: await listProveedores(nombre) });
  } catch (err) {
    next(err);
  }
};

export const postProveedor = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const proveedor = await createProveedor(parseBody(req.body ?? {}));
    res.status(201).json({ mensaje: "✅ Proveedor creado", proveedor });
  } catch (err) {
    next(err);
  }
};

export const putProveedor = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID inválido");
    const proveedor = await updateProveedor(id, parseBody(req.body ?? {}));
    res.json({ mensaje: "✅ Proveedor actualizado", proveedor });
  } catch (err) {
    next(err);
  }
};

export const removeProveedor = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) throw new AppError(400, "ID inválido");
    await deleteProveedor(id);
    res.json({ mensaje: "✅ Proveedor eliminado" });
  } catch (err) {
    next(err);
  }
};
