import { Router } from "express";
import {
  getReporteInventario,
  getReporteClientes,
  getReporteEjecutivo,
} from "../controllers/reportes.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

// Enforcement: con AUTH_ENFORCED=true los reportes operativos exigen sesión.
router.use(requireAuth);

// Reportes operativos: lectura pública para el dashboard.
router.get("/inventario", getReporteInventario);
router.get("/clientes", getReporteClientes);

// Reporte ejecutivo: requiere ADMIN.
router.get(
  "/ejecutivo",
  requireAuth,
  requireRole("ADMIN"),
  getReporteEjecutivo,
);

export default router;
