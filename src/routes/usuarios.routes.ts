import { Router } from "express";
import { getUsuarios, postUsuario } from "../controllers/usuarios.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

// Administración de usuarios: SIEMPRE requiere un ADMIN autenticado,
// independientemente de AUTH_ENFORCED.
router.use(requireAuth, requireRole("ADMIN"));

router.get("/", getUsuarios);
router.post("/", postUsuario);

export default router;
