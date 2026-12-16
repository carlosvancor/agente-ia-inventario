import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import type { AuthRequest } from "../middlewares/auth.middleware";
import {
  paginarEjecuciones,
  obtenerEjecucion,
} from "../services/auditoria.service";
import type { ModoEjecucion, EstadoEjecucion } from "../services/lib/limites";

/**
 * Consulta del registro de ejecuciones.
 *
 * Solo lectura. No hay endpoint para escribir aquí, y es a propósito: un
 * registro de auditoría que se puede editar por HTTP no prueba nada. Las filas
 * las escriben los ejecutores, dentro de la misma corrida que documentan.
 */

const MODOS: ModoEjecucion[] = ["SIMULACION", "REAL"];
const ESTADOS: EstadoEjecucion[] = ["EXITOSO", "PARCIAL", "FALLIDO"];

/**
 * Lee un entero de la query, o lanza 400.
 *
 * Un `page=abc` que se interpretara como 1 devolvería la primera página sin
 * decir que la petición estaba mal, y quien pagina en bucle no se enteraría
 * nunca.
 */
function entero(valor: unknown, nombre: string, min: number, max: number): number | undefined {
  if (valor === undefined) return undefined;
  const n = Number(valor);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError(400, `"${nombre}" debe ser un entero entre ${min} y ${max}`);
  }
  return n;
}

/** Lee una fecha ISO de la query, o lanza 400. */
function fecha(valor: unknown, nombre: string): Date | undefined {
  if (valor === undefined) return undefined;
  const d = new Date(String(valor));
  if (Number.isNaN(d.getTime())) {
    throw new AppError(400, `"${nombre}" no es una fecha válida`);
  }
  return d;
}

/**
 * GET /api/auditoria/ejecuciones
 *
 * ── Por qué `pageSize` por encima de 100 se rechaza y no se recorta ──────────
 *
 * Recortar en silencio es la clase de amabilidad que produce errores caros:
 * quien pide 500 y recibe 100 cree que ha visto el registro entero de ese
 * tramo, y saca conclusiones sobre lo que no vio. El 400 le dice exactamente
 * cuál es el máximo.
 */
export const listarEjecucionesController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const q = req.query as Record<string, unknown>;

    const modo = q.modo === undefined ? undefined : String(q.modo);
    if (modo !== undefined && !MODOS.includes(modo as ModoEjecucion)) {
      throw new AppError(400, `"modo" debe ser ${MODOS.join(" o ")}`);
    }
    const estado = q.estado === undefined ? undefined : String(q.estado);
    if (estado !== undefined && !ESTADOS.includes(estado as EstadoEjecucion)) {
      throw new AppError(400, `"estado" debe ser ${ESTADOS.join(", ")}`);
    }

    const desde = fecha(q.desde, "desde");
    const hasta = fecha(q.hasta, "hasta");
    if (desde && hasta && desde > hasta) {
      throw new AppError(400, '"desde" no puede ser posterior a "hasta"');
    }

    const pagina = await paginarEjecuciones({
      page: entero(q.page, "page", 1, 1_000_000),
      pageSize: entero(q.pageSize, "pageSize", 1, 100),
      modo: modo as ModoEjecucion | undefined,
      estado: estado as EstadoEjecucion | undefined,
      actorId: entero(q.actorId, "actorId", 1, Number.MAX_SAFE_INTEGER),
      desde,
      hasta,
    });

    res.json(pagina);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/auditoria/ejecuciones/:id
 *
 * El detalle de una corrida. `error` puede traer el mensaje de un fallo del
 * ejecutor —un conflicto de concurrencia, un origen sin stock—, que es
 * información operativa y no contiene credenciales: los servicios construyen
 * esos textos, no los copian de excepciones de la base.
 */
export const obtenerEjecucionController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AppError(400, "Id de ejecución inválido");
    }
    res.json({ data: await obtenerEjecucion(id) });
  } catch (err) {
    next(err);
  }
};
