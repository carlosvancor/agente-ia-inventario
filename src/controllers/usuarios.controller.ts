import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import {
  listUsuarios,
  listRoles,
  createUsuario,
} from "../services/usuarios.service";
import { AuthRequest } from "../middlewares/auth.middleware";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// GET /api/usuarios  → lista de usuarios + roles disponibles
export const getUsuarios = async (
  _req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [data, roles] = await Promise.all([listUsuarios(), listRoles()]);
    res.json({ data, roles });
  } catch (err) {
    next(err);
  }
};

// POST /api/usuarios  Body: { email, password, nombre?, rol?, sucursalId? }
export const postUsuario = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const b = req.body ?? {};
    const email =
      typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (!EMAIL_RE.test(email)) throw new AppError(400, "Email inválido");

    const password = typeof b.password === "string" ? b.password : "";
    if (password.length < 6)
      throw new AppError(400, "La contraseña debe tener al menos 6 caracteres");

    const rolNombre = typeof b.rol === "string" && b.rol ? b.rol : "VENDEDOR";
    const nombre = b.nombre ? String(b.nombre).trim() : null;
    const sucursalId = b.sucursalId ? Number(b.sucursalId) : null;

    const usuario = await createUsuario({
      email,
      password,
      nombre,
      rolNombre,
      sucursalId,
    });
    res.status(201).json({ mensaje: "✅ Usuario creado", usuario });
  } catch (err) {
    next(err);
  }
};
