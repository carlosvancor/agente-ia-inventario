import { Router } from "express";
import {
  getCompras,
  postCompra,
  recibirCompra,
} from "../controllers/compras.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

// Enforcement: la lectura exige sesión con AUTH_ENFORCED=true; la escritura ya pide rol.
router.use(requireAuth);

// Lectura pública de órdenes (dashboard).
router.get("/", getCompras);

// Crear y recibir órdenes: requiere ADMIN o COMPRAS.
router.post("/", requireAuth, requireRole("ADMIN", "COMPRAS"), postCompra);
router.post(
  "/:id/recibir",
  requireAuth,
  requireRole("ADMIN", "COMPRAS"),
  recibirCompra,
);

export default router;
