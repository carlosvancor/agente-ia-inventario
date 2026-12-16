import { Router } from "express";
import {
  getClientes,
  postCliente,
  putCliente,
  removeCliente,
  getVentasDeCliente,
} from "../controllers/clientes.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

// Enforcement: con AUTH_ENFORCED=true todo el CRM de clientes exige sesión.
router.use(requireAuth);

// ── CRM: Clientes ────────────────────────────────────────────────────────────────
// GET    /api/clientes?nombre=&tipo=&pagina=1&limite=10  → lista paginada
router.get("/", getClientes);

// GET    /api/clientes/:id/ventas  → ventas asociadas al cliente
router.get("/:id/ventas", getVentasDeCliente);

// POST   /api/clientes             Body: { nombre*, telefono?, email?, tipo?, notas? }
router.post("/", postCliente);

// PUT    /api/clientes/:id         → actualizar datos básicos
router.put("/:id", putCliente);

// DELETE /api/clientes/:id         → borrado directo (ventas se desvinculan)
router.delete("/:id", removeCliente);

export default router;
