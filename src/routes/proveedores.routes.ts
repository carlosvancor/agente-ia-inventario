import { Router } from "express";
import {
  getProveedores,
  postProveedor,
  putProveedor,
  removeProveedor,
} from "../controllers/proveedores.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

// Enforcement: la lectura exige sesión con AUTH_ENFORCED=true; la escritura ya pide rol.
router.use(requireAuth);

// Lectura pública (para poblar selects del dashboard).
router.get("/", getProveedores);

// Escritura: requiere ADMIN o COMPRAS.
router.post("/", requireAuth, requireRole("ADMIN", "COMPRAS"), postProveedor);
router.put("/:id", requireAuth, requireRole("ADMIN", "COMPRAS"), putProveedor);
router.delete(
  "/:id",
  requireAuth,
  requireRole("ADMIN", "COMPRAS"),
  removeProveedor,
);

export default router;
