import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import { login, getUsuarioById } from "../services/auth.service";
import { AuthRequest } from "../middlewares/auth.middleware";

// POST /api/auth/login  Body: { email, password }
export const postLogin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    const password =
      typeof req.body?.password === "string" ? req.body.password : "";
    if (!email || !password)
      throw new AppError(400, "Email y contraseña son obligatorios");

    const result = await login(email, password);
    res.json(result);
  } catch (err) {
    next(err);
  }
};

// GET /api/auth/me  (requiere token)
export const getMe = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError(401, "No autenticado");
    const usuario = await getUsuarioById(req.user.userId);
    res.json(usuario);
  } catch (err) {
    next(err);
  }
};
