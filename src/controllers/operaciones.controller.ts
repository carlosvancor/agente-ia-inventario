import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import type { AuthRequest } from "../middlewares/auth.middleware";
import {
  claveProhibida,
  type ActorAutenticado,
} from "../services/lib/actor";
import { LIMITES_OPERATIVOS } from "../services/lib/limites";
import { correrTraslados } from "../services/traslados.service";
import { correrReposicion } from "../services/reposicion.service";

/**
 * Frontera operativa: simular y ejecutar, siempre con identidad y topes del
 * servidor.
 *
 * ── Las dos cosas que este archivo saca de manos del cliente ─────────────────
 *
 * **Quién eres.** El actor sale de `req.user`, que solo existe si `requireAuth`
 * verificó la firma del token. Nada del cuerpo ni de la query participa.
 *
 * **Con qué topes corres.** Los pone `LIMITES_OPERATIVOS`, congelado. Los
 * controladores llaman a `correrTraslados` / `correrReposicion`, cuya firma no
 * tiene dónde poner unos límites: no es que no los pasemos, es que no se puede.
 *
 * ── Por qué se rechaza en vez de ignorar ─────────────────────────────────────
 *
 * Quien manda `maxValorPorTraslado: 999999999` y recibe un 200 se queda
 * creyendo que su tope se aplicó. El 400 que nombra la clave es la única
 * respuesta que no engaña, y convierte un intento de saltarse el control en un
 * error visible en vez de en un silencio.
 */

/** Construye la identidad de la corrida. Solo desde la sesión. */
function actorDeLaSesion(req: AuthRequest): ActorAutenticado {
  const email = req.user?.email?.trim();
  if (!email) throw new AppError(401, "No autenticado");
  return {
    // Puede quedar nulo si la cuenta se dio de baja después de emitir el token.
    // La operación no puede caerse por eso: el correo es el snapshot que
    // sobrevive y `resolverActorId` se encarga del vínculo.
    id: req.user!.userId ?? null,
    email,
    rol: req.user!.rol,
  };
}

/** Corta la petición si intenta suplantar identidad o aflojar los topes. */
function rechazarInyeccion(req: AuthRequest): void {
  const clave = claveProhibida(
    req.body as Record<string, unknown> | undefined,
    req.query as Record<string, unknown> | undefined,
  );
  if (clave) {
    throw new AppError(
      400,
      `El parámetro "${clave}" no se acepta: la identidad la pone la sesión y ` +
        `los límites los pone el servidor`,
    );
  }
}

/** Lo que se devuelve de una corrida de traslados, sin filas de negocio. */
const informeTraslados = (r: Awaited<ReturnType<typeof correrTraslados>>) => ({
  modo: r.modo,
  auditoriaId: r.auditoriaId,
  candidatos: r.candidatas,
  traslados: r.ejecutados,
  unidades: r.unidadesMovidas,
  valorEstimado: r.valorTotalMovido,
  requierenAprobacion: r.pendientesAprobacion ?? 0,
  omitidos: r.omitidos,
  fallidos: r.fallidos,
  alertasResueltas: r.alertasResueltas,
  advertencias: r.advertencias,
  // Solo el motivo y a qué recomendación corresponde: quien revisa necesita
  // saber por qué no se hizo algo, no el detalle del inventario.
  omisiones: r.detalle
    .filter((d) => !d.ok)
    .map((d) => ({ recomendacionId: d.recomendacionId, motivo: d.motivo })),
  limitesAplicados: LIMITES_OPERATIVOS,
});

/** Lo mismo para una corrida de compras. */
const informeReposicion = (r: Awaited<ReturnType<typeof correrReposicion>>) => ({
  modo: r.modo,
  auditoriaId: r.auditoriaId,
  candidatos: r.candidatas,
  ordenes: r.ordenesCreadas,
  unidades: r.unidadesPedidas,
  valorEstimado: r.valorTotalMovido,
  omitidas: r.omitidas,
  advertencias: r.advertencias,
  omisiones: r.detalle
    .filter((d) => !d.ok)
    .map((d) => ({ recomendacionId: d.recomendacionId, motivo: d.motivo })),
  limitesAplicados: LIMITES_OPERATIVOS,
});

// ── Traslados ────────────────────────────────────────────────────────────────

/**
 * POST /api/operaciones/traslados/simular
 *
 * Corre la transacción entera y la revierte. Lo que informa no es una
 * estimación paralela: es lo que literalmente acaba de pasar dentro de una
 * transacción que luego se deshizo. Lo único que persiste es el registro de
 * auditoría, en modo SIMULACION.
 */
export const simularTraslados = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    rechazarInyeccion(req);
    const r = await correrTraslados(actorDeLaSesion(req), "SIMULACION");
    res.json({ mensaje: "Simulación completada. No se movió nada.", ...informeTraslados(r) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/operaciones/traslados/ejecutar
 *
 * Mueve mercancía de verdad, con los topes del servidor. Lo que supera el
 * máximo por traslado no se ejecuta ni se descarta: queda en
 * PENDIENTE_APROBACION esperando una firma.
 */
export const ejecutarTraslados = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    rechazarInyeccion(req);
    const r = await correrTraslados(actorDeLaSesion(req), "REAL");
    res.json({ mensaje: "Corrida de traslados completada.", ...informeTraslados(r) });
  } catch (err) {
    next(err);
  }
};

// ── Reposición ───────────────────────────────────────────────────────────────

/** POST /api/operaciones/reposicion/simular */
export const simularReposicion = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    rechazarInyeccion(req);
    const r = await correrReposicion(actorDeLaSesion(req), "SIMULACION");
    res.json({ mensaje: "Simulación completada. No se emitió ninguna orden.", ...informeReposicion(r) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/operaciones/reposicion/ejecutar
 *
 * Emite órdenes en PENDIENTE y se detiene ahí. NO recibe la mercancía: sumar
 * stock que no ha llegado es una mentira contable que además dispararía la
 * reconciliación del ledger contra un inventario físico que no existe.
 */
export const ejecutarReposicion = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    rechazarInyeccion(req);
    const r = await correrReposicion(actorDeLaSesion(req), "REAL");
    res.json({ mensaje: "Corrida de reposición completada.", ...informeReposicion(r) });
  } catch (err) {
    next(err);
  }
};
