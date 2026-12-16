import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import { AuthRequest } from "../middlewares/auth.middleware";
import { conversar, cerrar } from "../agent/orquestador";
import { PRESUPUESTO } from "../agent/config";
import type { IdentidadHumana } from "../agent/api-client";
import {
  crearTarea,
  tareaDe,
  marcarProcesando,
  completar,
  fallar,
  cancelar,
  vistaDe,
} from "../agent/tareas";

/**
 * Punto de entrada del Agente Inventario.
 *
 * ── Por qué a veces responde 202 ─────────────────────────────────────────────
 *
 * Este equipo genera a unos siete tokens por segundo. Una pregunta que necesita
 * el modelo puede tardar medio minuto, y hasta ahora eso acababa en un 504: el
 * usuario sin respuesta Y la CPU gastada para nada.
 *
 * Ahora, si a los doce segundos sigue trabajando, se devuelve un identificador
 * y **el trabajo continúa**. Se puede recoger el resultado o cancelarlo.
 *
 * ── Por qué el 202 también trae `respuesta` ──────────────────────────────────
 *
 * Porque el dashboard hace `r.ok ? d.respuesta : d.error`, y un 202 es `ok`.
 * Sin ese campo mostraría "undefined". Incluyéndolo, un cliente que no sepa
 * nada de tareas enseña "estoy preparando el asistente…" —justo lo que hay que
 * decirle al usuario— y uno que sí las conozca usa `tareaId`. Compatibilidad
 * hacia atrás sin tocar la interfaz.
 *
 * ── Lo que el cliente NO puede mandar ────────────────────────────────────────
 *
 * Ni herramientas, ni prompt, ni modelo, ni límites, ni token. Lo decide el
 * servidor. Si llegan, se rechaza: ignorarlo en silencio dejaría al cliente
 * creyendo que su parámetro se aplicó.
 */

/** Lo que el cuerpo de una petición al agente jamás puede traer. */
const PROHIBIDAS = [
  "system", "systemPrompt", "prompt", "promptSistema",
  "tools", "herramientas", "modelo", "model",
  "token", "actorEmail", "actorId", "rol", "limites",
  "maxTokens", "temperature", "keep_alive",
];

/** Identidad de quien pregunta. Solo desde la sesión verificada. */
function duenioDe(req: AuthRequest): string {
  const email = req.user?.email?.trim();
  if (!email) throw new AppError(401, "No autenticado");
  return email;
}

/**
 * La persona a la que se atribuirá todo lo que el agente haga en este turno.
 *
 * ── Por qué sale de `req.user` y de ningún otro sitio ────────────────────────
 *
 * `req.user` solo existe si `requireAuth` verificó la firma del token. El
 * cuerpo de la petición no puede aportar nada de esto: `PROHIBIDAS` rechaza
 * `actorEmail`, `actorId` y `rol` con un 400 antes de llegar aquí, así que no
 * hay una segunda vía que alguien pueda preferir por comodidad.
 *
 * Se exige `userId` además del correo. El correo solo sirve de etiqueta legible
 * en la auditoría; el vínculo con la cuenta es el id, y sin él la fila quedaría
 * huérfana justo cuando hiciera falta seguirla.
 */
function actorDeLaSesion(req: AuthRequest): IdentidadHumana {
  const email = req.user?.email?.trim();
  const userId = req.user?.userId;
  const organizationId = req.user?.organizationId?.trim();
  if (!email || !Number.isInteger(userId) || (userId as number) <= 0) {
    throw new AppError(401, "No autenticado");
  }
  // La organización se exige igual que el correo, y por el mismo motivo: sin
  // ella el agente firmaría un token que `requireAuth` rechazaría, y la
  // herramienta fallaría a mitad del turno con un error opaco en vez de aquí,
  // donde se puede decir qué pasa.
  if (!organizationId) {
    throw new AppError(401, "Sesión sin organización: vuelve a iniciar sesión");
  }
  return {
    userId: userId as number,
    email,
    sucursalId: req.user?.sucursalId ?? null,
    organizationId,
  };
}

// POST /api/agente  Body: { mensaje, sucursalId?, sesionId? }
export const postAgente = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;

    for (const clave of PROHIBIDAS) {
      if (Object.prototype.hasOwnProperty.call(b, clave)) {
        throw new AppError(
          400,
          `El parámetro "${clave}" no se acepta: la configuración del agente la pone el servidor`,
        );
      }
    }

    const mensaje = typeof b.mensaje === "string" ? b.mensaje.trim() : "";
    if (!mensaje) throw new AppError(400, 'Falta el campo "mensaje"');
    // La longitud se valida AQUI y no solo en el orquestador: si se dejara para
    // despues, una peticion mal formada gastaria una tarea y una comprobacion
    // de identidad antes de que nadie mirase el mensaje.
    if (mensaje.length > PRESUPUESTO.maxMensajeChars) {
      throw new AppError(
        400,
        `La pregunta es demasiado larga (máx. ${PRESUPUESTO.maxMensajeChars} caracteres)`,
      );
    }

    const sucursalId = b.sucursalId ? Number(b.sucursalId) : undefined;
    if (sucursalId !== undefined && (!Number.isInteger(sucursalId) || sucursalId <= 0)) {
      throw new AppError(400, '"sucursalId" debe ser un entero positivo');
    }
    const sesionId = typeof b.sesionId === "string" ? b.sesionId : undefined;
    const duenio = duenioDe(req);

    // ── La carrera: o contesta pronto, o se convierte en tarea ──────────────
    //
    // La misma promesa sirve para las dos cosas. Si gana el trabajo, se
    // responde 200 y la tarea queda completada sin que nadie la mire. Si gana
    // el reloj, se responde 202 y el trabajo SIGUE, escribiendo su resultado
    // en la tarea cuando acabe. En ningún caso se tira lo ya generado.
    const tarea = crearTarea(duenio, sesionId ?? "");
    marcarProcesando(tarea.id);

    const trabajo = conversar({
      mensaje,
      sucursalId,
      sesionId,
      tareaId: tarea.id,
      cancelacion: tarea.abortar?.signal,
      actor: actorDeLaSesion(req),
    })
      .then((r) => {
        completar(tarea.id, r.respuesta, r.skills);
        return r;
      })
      .catch((e) => {
        const mensajeSeguro =
          e instanceof AppError
            ? e.message
            : "No se pudo completar la consulta. Inténtalo de nuevo.";
        fallar(tarea.id, mensajeSeguro);
        throw e;
      });

    const reloj = new Promise<void>((r) =>
      setTimeout(r, PRESUPUESTO.umbralAsincronoMs),
    );

    const cual = await Promise.race([
      trabajo.then(
        (r) => ({ tipo: "listo" as const, r, e: undefined }),
        (e) => ({ tipo: "error" as const, r: undefined, e }),
      ),
      reloj.then(() => ({ tipo: "tarde" as const, r: undefined, e: undefined })),
    ]);

    if (cual.tipo === "listo") {
      res.json({ ...cual.r, tareaId: tarea.id });
      return;
    }
    if (cual.tipo === "error") {
      throw cual.e;
    }

    // Sigue trabajando. Se avisa y se deja correr.
    // El plazo que se anuncia sale de lo medido en ensayo, no de una estimación:
    // un turno que necesita el modelo con este descargado tarda unos 75 s, y en
    // caliente unos 37 s. Prometer menos convierte una espera normal en una
    // avería a ojos de quien pregunta.
    const aviso =
      "Estoy preparando el asistente local. La primera respuesta puede tardar " +
      "un minuto y medio; las siguientes son bastante más rápidas.";
    res.status(202).json({
      estado: "PREPARANDO",
      tareaId: tarea.id,
      mensaje: aviso,
      // Para el cliente que no conoce las tareas: ve el aviso, no un hueco.
      respuesta: aviso,
      skills: [],
      sesionId: sesionId ?? tarea.sesionId,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/agente/tareas/:id
 *
 * Responde 404 tanto si la tarea no existe como si es de otra persona.
 * Distinguirlas permitiría averiguar qué identificadores están vivos.
 */
export const estadoTareaAgente = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const duenio = duenioDe(req);
    const id = String(req.params.id ?? "");
    const t = id ? tareaDe(id, duenio) : null;
    if (!t) throw new AppError(404, "No hay ninguna consulta con ese identificador");
    res.json(vistaDe(t));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/agente/tareas/:id/cancelar
 *
 * Idempotente: cancelar algo ya cancelado devuelve el mismo estado, no un
 * error. Y cancelar algo ya terminado no lo deshace —devuelve el estado real—,
 * porque deshacerlo sería mentir sobre lo que pasó.
 */
export const cancelarTareaAgente = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const duenio = duenioDe(req);
    const id = String(req.params.id ?? "");
    const estado = id ? cancelar(id, duenio) : null;
    if (!estado) throw new AppError(404, "No hay ninguna consulta con ese identificador");
    res.json({ tareaId: id, estado });
  } catch (err) {
    next(err);
  }
};

// POST /api/agente/sesiones/:id/cerrar
export const cerrarSesionAgente = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = String(req.params.id ?? "");
    if (!id) throw new AppError(400, "Falta el id de sesión");
    // Se responde igual exista o no: decir "esa sesión no existe" permitiría
    // averiguar qué identificadores están activos.
    cerrar(id);
    res.json({ mensaje: "Sesión cerrada." });
  } catch (err) {
    next(err);
  }
};
