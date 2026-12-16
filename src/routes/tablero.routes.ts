import { Router } from "express";
import {
  listarAlertasController,
  listarRecomendacionesController,
} from "../controllers/tablero.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

/**
 * Lectura del centro de alertas y del tablero de recomendaciones.
 *
 * ── Por qué ADMIN y AGENTE, y por qué solo lectura ───────────────────────────
 *
 * El agente necesita estos datos para su trabajo principal: explicar por qué el
 * sistema propone algo. Sin ellos solo puede describir inventario, y "¿por qué
 * recomiendas trasladar este producto?" se queda sin respuesta.
 *
 * No hay rutas de escritura, y no deben crearse por aquí: cambiar a mano el
 * estado de una alerta permitiría dar por cerrado un problema que sigue
 * existiendo, que es exactamente lo contrario de para lo que sirve un centro de
 * alertas. Los estados los mueven los detectores y el ejecutor.
 */
const router = Router();

router.use(requireAuth, requireRole("ADMIN", "AGENTE"));

router.get("/alertas", listarAlertasController);
router.get("/recomendaciones", listarRecomendacionesController);

export default router;
