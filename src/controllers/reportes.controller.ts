import { Request, Response, NextFunction } from "express";
import {
  reporteInventario,
  reporteClientes,
  reporteEjecutivo,
} from "../services/reportes.service";

export const getReporteInventario = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(await reporteInventario());
  } catch (err) {
    next(err);
  }
};

export const getReporteClientes = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(await reporteClientes());
  } catch (err) {
    next(err);
  }
};

// GET /api/reportes/ejecutivo?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&agrupacion=dia|semana|mes
export const getReporteEjecutivo = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const desde = req.query.desde ? String(req.query.desde) : undefined;
    const hasta = req.query.hasta ? String(req.query.hasta) : undefined;
    const agRaw = req.query.agrupacion ? String(req.query.agrupacion) : "dia";
    const agrupacion = (
      ["dia", "semana", "mes"].includes(agRaw) ? agRaw : "dia"
    ) as "dia" | "semana" | "mes";
    res.json(await reporteEjecutivo(desde, hasta, agrupacion));
  } catch (err) {
    next(err);
  }
};
