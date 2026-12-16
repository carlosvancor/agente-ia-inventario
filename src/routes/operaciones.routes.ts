import { Router } from "express";
import {
  simularTraslados,
  ejecutarTraslados,
  simularReposicion,
  ejecutarReposicion,
} from "../controllers/operaciones.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

/**
 * Frontera operativa: la única forma de pedir por HTTP que el sistema simule o
 * mueva mercancía.
 *
 * ── Por qué `requireAuth` y no `enforceIfEnabled` ────────────────────────────
 *
 * El resto de la API usa `enforceIfEnabled` para las lecturas, que solo bloquea
 * cuando `AUTH_ENFORCED=true`. Aquí no vale ni para simular: la simulación
 * también queda registrada con un nombre, y un endpoint que produce constancia
 * de quién hizo qué no puede depender de una variable de entorno para pedir
 * identidad.
 *
 * ── Por qué simular también exige rol ────────────────────────────────────────
 *
 * Porque una simulación es el mapa exacto de lo que el sistema movería: qué
 * producto, desde qué sede, cuánto vale. Es la información que querría alguien
 * antes de intentar mover algo, así que no queda abierta: la alcanzan ADMIN y
 * AGENTE, nadie más.
 *
 * ═════════════════════════════════════════════════════════════════════════════
 * CONTRATO DEL ROL AGENTE — APLICADO, NO SOLO DOCUMENTADO
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * Hasta el Bloque 1E esto era una lista en un comentario, y un agente con token
 * de ADMIN podía saltársela entera. Ahora el rol AGENTE existe y las rutas de
 * ejecución le devuelven 403.
 *
 * Que la restricción viva aquí y no en el prompt del modelo no es un detalle de
 * implementación: un prompt lo reinterpreta quien lo lee, y un modelo de
 * lenguaje puede concluir que esta vez conviene ejecutar. Un 403 no se
 * reinterpreta.
 *
 * PUEDE llamar (200), todas de solo lectura o sin efectos de negocio:
 *
 *   POST /api/operaciones/traslados/simular
 *   POST /api/operaciones/reposicion/simular
 *   GET  /api/auditoria/ejecuciones
 *   GET  /api/auditoria/ejecuciones/:id
 *   GET  /api/traslados/pendientes-aprobacion
 *
 * NO puede llamar (403), pase lo que pase:
 *
 *   POST /api/operaciones/traslados/ejecutar
 *   POST /api/operaciones/reposicion/ejecutar
 *   POST /api/traslados/:id/aprobar
 *
 * Tampoco alcanza /api/usuarios ni /api/clientes: la primera expone cuentas y
 * la segunda, nombres de personas y su historial de compras. Ninguna hace falta
 * para decidir sobre inventario.
 *
 * Y NO puede acceder en absoluto a: Prisma, PostgreSQL, los servicios de
 * escritura, la terminal, Docker, `.env` ni ningún fichero del proyecto. Su
 * única superficie es HTTP, autenticada, con las rutas de arriba.
 *
 * No existe endpoint para cambiar los límites, y no debe crearse: una política
 * que se puede cambiar por la misma vía que se ejecuta no es una política.
 * ═════════════════════════════════════════════════════════════════════════════
 */
const router = Router();

// Sesión obligatoria en todo lo que cuelga de aquí. Se aplica al router entero
// para que una ruta nueva nazca protegida, en vez de depender de que quien la
// añada se acuerde. El ROL, en cambio, va ruta por ruta: es justo la línea que
// separa mirar de mover, y tiene que estar escrita donde se ve.
router.use(requireAuth);

// ── Simular: no cambia nada de negocio ───────────────────────────────────────
//
// AGENTE llega hasta aquí. Simular no mueve una unidad: corre la transacción
// entera y la revierte, y lo único que persiste es la fila de auditoría. Es
// exactamente lo que un asistente necesita para responder "¿qué pasaría si…?"
// sin que nada pase.
const puedeMirar = requireRole("ADMIN", "AGENTE");

router.post("/traslados/simular", puedeMirar, simularTraslados);
router.post("/reposicion/simular", puedeMirar, simularReposicion);

// ── Ejecutar: mueve mercancía y emite órdenes ────────────────────────────────
//
// Solo ADMIN, y esto ya no es una recomendación en un comentario: un token de
// AGENTE recibe 403 aquí aunque quien lo use insista. La diferencia importa —
// un contrato documentado se lo salta cualquiera que no lo lea, incluido un
// modelo de lenguaje que decida que esta vez conviene.
const puedeMover = requireRole("ADMIN");

router.post("/traslados/ejecutar", puedeMover, ejecutarTraslados);
router.post("/reposicion/ejecutar", puedeMover, ejecutarReposicion);

export default router;
