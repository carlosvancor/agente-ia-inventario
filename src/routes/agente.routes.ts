import { Router } from "express";
import {
  postAgente,
  estadoTareaAgente,
  cancelarTareaAgente,
  cerrarSesionAgente,
} from "../controllers/agente.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";
import { agenteLimiter } from "../middlewares/rate-limit.middleware";

/**
 * Agente Inventario: conversación sobre inventario.
 *
 * ── Por qué exige sesión y rol, si antes era público ─────────────────────────
 *
 * El agente anterior no funcionaba —le faltaba la clave del proveedor de nube—
 * y sus cuatro herramientas eran de lectura. Este sí funciona, es local, y
 * llega a inventario, alertas, recomendaciones, auditoría y simulaciones.
 *
 * Dejarlo abierto significaría que cualquiera sin identificarse puede lanzar
 * simulaciones que quedan registradas a nombre del agente y no suyo: se pierde
 * exactamente la trazabilidad que los bloques anteriores construyeron.
 *
 * El dashboard no se rompe: ya muestra "Inicia sesión para usar el Agente IA"
 * cuando recibe un 401.
 *
 * ── Qué puede hacer el agente por dentro ─────────────────────────────────────
 *
 * Consultar y simular. Nada más. Se identifica ante su propia API con el rol
 * AGENTE, así que las rutas de ejecución y aprobación le responden 403 aunque
 * el modelo se empeñe. No es una promesa del prompt: es el middleware.
 */
const router = Router();

// Rate limit primero: protege del gasto de CPU antes incluso de validar sesión.
router.use(agenteLimiter);
router.use(requireAuth, requireRole("ADMIN", "AGENTE"));

router.post("/", postAgente);

// ── Consultas que tardan más de lo que se puede esperar ────────────────────
//
// Una pregunta que necesita el modelo puede tardar medio minuto en este equipo.
// En vez de agotar la petición HTTP y tirar el trabajo, se devuelve un
// identificador y se sigue trabajando. Estas dos rutas son para recogerlo o
// para abandonarlo, que además libera la CPU.
router.get("/tareas/:id", estadoTareaAgente);
router.post("/tareas/:id/cancelar", cancelarTareaAgente);

router.post("/sesiones/:id/cerrar", cerrarSesionAgente);

export default router;
