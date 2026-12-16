import { Router } from "express";
import { postOperacionInterna } from "../controllers/internal.controller";
import { requireServicio } from "../middlewares/service-auth.middleware";
import { internoLimiter } from "../middlewares/rate-limit.middleware";

/**
 * La puerta interna del Agente. No es una API pública y no debe parecerlo.
 *
 * ── Por qué `/internal/` y no `/api/` ────────────────────────────────────────
 *
 * Para que sea imposible confundirla al leer una configuración de proxy. Todo
 * lo que cuelga de `/api/` está pensado para un navegador con sesión humana;
 * esto solo lo llama otro servicio, y el prefijo lo dice sin tener que abrir el
 * archivo.
 *
 * ── El orden de los middlewares es la mitad del diseño ───────────────────────
 *
 *   1. rate limit   antes de todo: frena el gasto de CPU y de base incluso de
 *                   quien no tiene credencial
 *   2. credencial   antes de mirar el cuerpo: una petición sin credencial no
 *                   merece ni que se valide su JSON
 *   3. controlador  resuelve inquilino, comprueba permiso y ejecuta
 *
 * Invertir 1 y 2 haría que una inundación sin credencial costara una
 * comparación criptográfica por intento. Invertir 2 y 3 dejaría que un cuerpo
 * malformado revelara, por la forma del 400, qué campos espera la puerta.
 *
 * ── Solo POST, y solo con `:operacion` ───────────────────────────────────────
 *
 * No hay GET, ni PUT, ni DELETE, ni una ruta raíz que liste lo que existe. Un
 * método no declarado cae en el 404 de Express sin llegar a nada.
 */
const router = Router();

router.use(internoLimiter);
router.use(requireServicio);

router.post("/v1/inventario/:operacion", postOperacionInterna);

export default router;
