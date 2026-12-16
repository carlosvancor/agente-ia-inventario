import { Router } from "express";
import {
  listarEjecucionesController,
  obtenerEjecucionController,
} from "../controllers/auditoria.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

/**
 * Consulta del registro de ejecuciones. Solo lectura, solo ADMIN.
 *
 * No hay rutas de escritura y no debe haberlas: un registro de auditoría que se
 * puede editar por HTTP no prueba nada. Las filas las escriben los ejecutores,
 * dentro de la misma corrida que documentan.
 *
 * Exige sesión porque el registro dice quién movió qué y por cuánto dinero. El
 * rol AGENTE puede leerlo: saber qué corridas se han hecho y cómo terminaron es
 * justo el contexto que necesita para no proponer lo que ya se hizo, y leerlo no
 * permite hacer nada. Escribirlo no lo permite nadie, por HTTP.
 */
const router = Router();

router.use(requireAuth, requireRole("ADMIN", "AGENTE"));

router.get("/ejecuciones", listarEjecucionesController);
router.get("/ejecuciones/:id", obtenerEjecucionController);

export default router;
