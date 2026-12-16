import { Router } from "express";
import {
  aprobarTrasladoController,
  listarPendientesController,
} from "../controllers/traslados.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

/**
 * Rutas de aprobación de traslados.
 *
 * ── Por qué las dos exigen sesión, y no `enforceIfEnabled` ───────────────────
 *
 * El resto de la API usa `enforceIfEnabled` para las lecturas, que solo bloquea
 * cuando `AUTH_ENFORCED=true`. Aquí no vale: la aprobación mueve mercancía de
 * verdad y su registro de auditoría se queda sin responsable si no hay una
 * sesión detrás. Un endpoint que mueve stock no puede depender de una variable
 * de entorno para pedir identidad.
 *
 * El listado también la exige. Saber qué movimientos grandes están a punto de
 * ocurrir —y por cuánto— es información de operación, y además es el mapa de
 * exactamente lo que alguien podría querer aprobar de más.
 *
 * ── Por qué solo ADMIN firma ─────────────────────────────────────────────────
 *
 * Estos traslados están aquí precisamente porque superan el tope que el sistema
 * ejecuta solo. Si el rol que puede firmarlos fuera el mismo que opera el día a
 * día, el límite no separaría nada: sería un paso más en el mismo camino, no un
 * segundo par de ojos. Por eso AGENTE ve la cola pero no la firma: mirar y
 * autorizar son cosas distintas.
 *
 * `COMPRAS` sí aprueba órdenes de compra en `compras.routes.ts`, pero eso
 * compromete dinero futuro; esto mueve inventario que ya existe entre sedes que
 * responden por él.
 */
const router = Router();

// Qué está esperando una firma, de mayor a menor valor. AGENTE puede verlo: es
// lo que necesita para no volver a proponer algo que ya está en la cola.
// Firmarlo, no.
router.get(
  "/pendientes-aprobacion",
  requireAuth,
  requireRole("ADMIN", "AGENTE"),
  listarPendientesController,
);

// Autorizar y ejecutar uno concreto.
router.post(
  "/:id/aprobar",
  requireAuth,
  requireRole("ADMIN"),
  aprobarTrasladoController,
);

export default router;
