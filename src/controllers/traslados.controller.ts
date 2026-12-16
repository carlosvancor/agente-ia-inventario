import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import { prisma } from "../utils/prisma";
import type { AuthRequest } from "../middlewares/auth.middleware";
import {
  aprobarTraslado,
  listarPendientesDeAprobacion,
} from "../services/traslados.service";

/**
 * Aprobación de traslados que superan el límite de valor automático.
 *
 * ── Por qué el correo sale de la sesión y no del cuerpo ──────────────────────
 *
 * Es la decisión que da sentido a todo lo demás. `AuditoriaEjecucion.actorEmail`
 * queda como constancia de quién autorizó mover mercancía; si ese dato lo
 * enviara el cliente en el body, cualquiera podría firmar con el correo de otro
 * y el registro documentaría una mentira con toda formalidad.
 *
 * El token ya lo trae verificado (`JwtPayload.email`), así que el controlador no
 * lee identidad de ningún sitio más. El `userId` va también, para que la
 * auditoría enlace con la cuenta mientras exista.
 */

/**
 * POST /api/traslados/:id/aprobar
 *
 * Autoriza y ejecuta un traslado que estaba esperando firma. La validación de
 * fondo —que exista, que de verdad esté esperando aprobación, que el origen
 * siga pudiendo ceder— la hace el servicio, y por eso no se repite aquí: una
 * segunda copia de esas reglas se desincronizaría de la primera.
 *
 * Lo único que valida el controlador es lo suyo: la forma del parámetro y que
 * haya una identidad detrás de la petición.
 */
export const aprobarTrasladoController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AppError(400, "Id de traslado inválido");
    }

    // `requireAuth` ya lo garantiza, pero un correo vacío en el token dejaría
    // una auditoría sin responsable, y eso no puede pasar en silencio.
    const email = req.user?.email?.trim();
    if (!email) throw new AppError(401, "No autenticado");

    const resumen = await aprobarTraslado(
      id,
      { actorId: req.user!.userId, actorEmail: email },
      { usuarioId: req.user!.userId },
    );

    // El servicio devuelve un resumen de corrida, no una excepción, cuando la
    // ejecución no llega a hacerse: el origen puede haberse quedado sin stock
    // entre la propuesta y la firma. Eso no es un error del cliente, pero
    // tampoco es un éxito, y decir 200 sería mentir por omisión.
    if (resumen.ejecutados === 0) {
      const motivo = resumen.detalle[0]?.motivo ?? "no se pudo ejecutar";
      throw new AppError(409, `El traslado se aprobó pero no pudo ejecutarse: ${motivo}`);
    }

    const traslado = await prisma.traslado.findUnique({ where: { id } });
    res.json({
      mensaje: "✅ Traslado aprobado y ejecutado",
      traslado,
      auditoriaId: resumen.auditoriaId,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/traslados/pendientes-aprobacion
 *
 * Lo que está esperando una firma, de mayor a menor valor. Exige sesión igual
 * que la aprobación: saber qué movimientos grandes están a punto de ocurrir es
 * información de operación, no un listado público.
 */
export const listarPendientesController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const limite = req.query.limite ? Number(req.query.limite) : undefined;
    if (limite !== undefined && (!Number.isInteger(limite) || limite <= 0)) {
      throw new AppError(400, "El límite debe ser un entero positivo");
    }
    const pendientes = await listarPendientesDeAprobacion(limite);
    res.json({ total: pendientes.length, data: pendientes });
  } catch (err) {
    next(err);
  }
};
