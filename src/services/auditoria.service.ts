import { Prisma } from "@prisma/client";
import { prisma } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";
import { AppError } from "../utils/errors";
import type { ModoEjecucion, EstadoEjecucion } from "./lib/limites";

/**
 * Registro de auditoría de las corridas automáticas.
 *
 * ── Qué pregunta responde ────────────────────────────────────────────────────
 *
 * El ledger dice qué le pasó a cada unidad. Esto dice **quién lo pidió** y cómo
 * acabó la corrida entera. Sin ello, si mañana aparecieran trescientas unidades
 * en otra sede, reconstruir quién lo ordenó sería cruzar marcas de tiempo del
 * ledger y adivinar.
 *
 * ── Por qué la fila se abre ANTES de ejecutar ────────────────────────────────
 *
 * Porque si se escribiera al terminar, una corrida que muere a mitad —el
 * proceso se cae, alguien mata el contenedor— no dejaría ni rastro, y sería
 * justo la corrida sobre la que hay que preguntar. Abriendo la fila primero,
 * una ejecución interrumpida deja una fila con `fechaFin` nula: esa fila
 * abierta ES la señal.
 *
 * ── Por qué no hay transacción alrededor ─────────────────────────────────────
 *
 * A propósito. Si el registro compartiera transacción con lo que audita, un
 * fallo del trabajo borraría también la constancia de que se intentó. La
 * auditoría tiene que sobrevivir precisamente a lo que sale mal.
 */

// ── Tipos ────────────────────────────────────────────────────────────────────

export interface Actor {
  /** Id del usuario, si lo lanzó una persona con cuenta. */
  actorId?: number;
  /**
   * Snapshot de identidad. Sobrevive al borrado de la cuenta y también cubre al
   * propio sistema en las corridas programadas, sin inventar un usuario
   * ficticio en la tabla de cuentas.
   */
  actorEmail: string;
}

export interface CierreEjecucion {
  estado: EstadoEjecucion;
  trasladosEjecutados?: number;
  trasladosFallidos?: number;
  ordenesCreadas?: number;
  ordenesFallidas?: number;
  valorTotalMovido?: number;
  error?: string;
}

export interface FiltroEjecuciones {
  actorId?: number;
  modo?: ModoEjecucion;
  estado?: EstadoEjecucion;
  desde?: Date;
  hasta?: Date;
  /** Solo las que quedaron abiertas: corridas que no llegaron a terminar. */
  soloAbiertas?: boolean;
  limite?: number;
}

/** Identificador convencional del sistema cuando no hay persona detrás. */
export const ACTOR_SISTEMA = "sistema@inventario.local";

// ── Apertura y cierre ────────────────────────────────────────────────────────

/**
 * Abre el registro de una corrida y devuelve su id.
 *
 * El id es lo que después hay que pasarle a `finalizarEjecucion`. Si nadie lo
 * hace, la fila se queda abierta, que es exactamente lo que se quiere.
 */
/**
 * Devuelve el id solo si la cuenta existe todavía; si no, `null`.
 *
 * ── Por qué hace falta ───────────────────────────────────────────────────────
 *
 * Tanto `AuditoriaEjecucion.actorId` como `MovimientoInventario.usuarioId`
 * tienen clave foránea contra `Usuario`. Un token válido de alguien a quien
 * dieron de baja después traería un id que ya no existe, y el INSERT fallaría:
 * la ejecución entera se caería, y quedaría sin registrar precisamente la
 * corrida que más falta hace documentar.
 *
 * Es el caso que el diseño ya prevé —las dos columnas son nullable y sus FK son
 * SET NULL, y por eso el correo y el actor son snapshots de texto—, así que se
 * resuelve igual que el día que borren la cuenta: se conserva la identidad
 * legible y el vínculo se deja en nulo.
 *
 * Se consulta una vez por corrida, no por operación.
 */
export async function resolverActorId(
  actorId: number | undefined,
): Promise<number | null> {
  if (actorId === undefined) return null;
  const cuenta = await prisma.usuario.findUnique({
    where: { id: actorId },
    select: { id: true },
  });
  return cuenta?.id ?? null;
}

export async function iniciarEjecucion(
  modo: ModoEjecucion,
  actor: Actor,
): Promise<number> {
  const email = (actor.actorEmail ?? "").trim();
  if (!email) {
    // La base también lo impide con un CHECK. Aquí se lanza antes para dar un
    // mensaje que se entienda, en vez de un error de restricción.
    throw new AppError(400, "Toda ejecución tiene que registrar quién la lanzó");
  }
  if (actor.actorId !== undefined && (!Number.isInteger(actor.actorId) || actor.actorId <= 0)) {
    throw new AppError(400, "Id de actor inválido");
  }

  const fila = await prisma.auditoriaEjecucion.create({
    data: { modo, actorId: await resolverActorId(actor.actorId), actorEmail: email },
    select: { id: true },
  });
  return fila.id;
}

/**
 * Cierra el registro con el resultado.
 *
 * Se llama SIEMPRE, también cuando la corrida revienta: ese es el caso en el
 * que el registro más falta hace. Por eso quien lo usa lo pone en un `finally`
 * o en el `catch`, nunca solo en el camino feliz.
 */
export async function finalizarEjecucion(
  id: number,
  cierre: CierreEjecucion,
): Promise<void> {
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, "Id de ejecución inválido");
  }

  // ── El reloj de la base, y solo el de la base ───────────────────────────────
  //
  // `fechaInicio` nace con `DEFAULT now()`, es decir con el reloj de PostgreSQL.
  // Aquí se usaba `new Date()`, el de Node. Son dos relojes, y en una corrida
  // que dura menos de un milisegundo basta una fracción de desfase para que el
  // fin quede ANTES que el inicio: el CHECK aborta el cierre y la corrida se
  // queda registrada como abierta para siempre.
  //
  // No era teórico. La suite de auditoría fallaba en tres de cada cinco pasadas
  // por esto, siempre con `AuditoriaEjecucion_fin_despues_de_inicio`.
  //
  // ── Por qué GREATEST y no NOW() a secas ────────────────────────────────────
  //
  // Con `NOW()` los dos timestamps ya vendrían del mismo reloj, que es el 99 %
  // del problema. Pero un ajuste de NTP hacia atrás entre el inicio y el fin
  // volvería a invertirlos, y el modo de fallo sería el mismo: una fila que no
  // se puede cerrar. `GREATEST` lo hace imposible por construcción — el fin
  // nunca puede ser anterior al inicio, pase lo que pase con el reloj.
  //
  // ── Por qué se LEE el instante en vez de escribirlo en el UPDATE ───────────
  //
  // Un `UPDATE ... SET "fechaFin" = NOW()` en crudo saldría de la extensión de
  // tenancy y habría que escribirle el filtro de organización a mano. En un
  // camino de auditoría prefiero no tener ese punto que alguien pueda olvidar:
  // esta consulta solo LEE, y la escritura sigue siendo el `update()` de
  // siempre, con su filtro automático y sus mismos errores.
  const org = orgParaSql("finalizarEjecucion");
  const instantes = await prisma.$queryRaw<{ fin: Date }[]>`
    SELECT GREATEST(NOW(), "fechaInicio") AS fin
      FROM "AuditoriaEjecucion"
     WHERE "id" = ${id}
       AND "organizationId" = ${org}
  `;

  // Si no hay fila, NO se decide aquí: se deja que el `update()` de abajo falle
  // como siempre lo ha hecho. Adelantar el error cambiaría el que ve quien
  // llama, y este bloque solo viene a arreglar el reloj.
  const fechaFin = instantes[0]?.fin ?? new Date();

  await prisma.auditoriaEjecucion.update({
    where: { id },
    data: {
      fechaFin,
      estado: cierre.estado,
      trasladosEjecutados: cierre.trasladosEjecutados ?? 0,
      trasladosFallidos: cierre.trasladosFallidos ?? 0,
      ordenesCreadas: cierre.ordenesCreadas ?? 0,
      ordenesFallidas: cierre.ordenesFallidas ?? 0,
      valorTotalMovido: Math.max(0, cierre.valorTotalMovido ?? 0),
      // Se recorta a lo que cabe cómodamente en una lectura. Un volcado de pila
      // entero no aporta nada aquí y sí llena la tabla.
      error: cierre.error ? cierre.error.slice(0, 500) : null,
    },
  });
}

/**
 * Decide el estado final a partir de lo que salió y lo que falló.
 *
 * Se centraliza para que los dos ejecutores lo cuenten igual: PARCIAL cuando
 * algo salió y algo falló, FALLIDO cuando no salió nada y hubo fallos.
 */
export function estadoSegunResultado(
  hechos: number,
  fallidos: number,
  huboError = false,
): EstadoEjecucion {
  if (huboError) return "FALLIDO";
  if (fallidos === 0) return "EXITOSO";
  return hechos > 0 ? "PARCIAL" : "FALLIDO";
}

// ── Consulta ─────────────────────────────────────────────────────────────────

/** Las corridas, de la más reciente hacia atrás. */
export async function listarEjecuciones(filtro: FiltroEjecuciones = {}) {
  const limite = Math.min(200, Math.max(1, filtro.limite ?? 50));
  return prisma.auditoriaEjecucion.findMany({
    where: dondeDe(filtro),
    orderBy: { fechaInicio: "desc" },
    take: limite,
  });
}

/** El `where` que comparten el listado simple y el paginado. */
function dondeDe(filtro: FiltroEjecuciones): Prisma.AuditoriaEjecucionWhereInput {
  const rango: Prisma.DateTimeFilter = {};
  if (filtro.desde) rango.gte = filtro.desde;
  if (filtro.hasta) rango.lte = filtro.hasta;
  return {
    ...(filtro.actorId !== undefined ? { actorId: filtro.actorId } : {}),
    ...(filtro.modo ? { modo: filtro.modo } : {}),
    ...(filtro.estado ? { estado: filtro.estado } : {}),
    ...(filtro.soloAbiertas ? { fechaFin: null } : {}),
    ...(filtro.desde || filtro.hasta ? { fechaInicio: rango } : {}),
  };
}

export interface PaginaEjecuciones {
  page: number;
  pageSize: number;
  total: number;
  totalPaginas: number;
  data: Awaited<ReturnType<typeof listarEjecuciones>>;
}

/**
 * Una página del registro, con el total real.
 *
 * ── Por qué devuelve el total y no solo las filas ───────────────────────────
 *
 * Sin el total, quien consulta no sabe si está viendo el registro entero o la
 * punta de algo mucho más grande, y esa diferencia es justo lo que importa
 * cuando lo que se audita son operaciones que mueven mercancía. Cuesta una
 * consulta de conteo más, sobre columnas indexadas.
 *
 * ── Por qué `page` y no un cursor ───────────────────────────────────────────
 *
 * Porque quien revisa un registro de auditoría salta a páginas concretas y
 * vuelve atrás, no recorre una lista infinita. La deriva de un `skip` cuando
 * llegan filas nuevas es aceptable aquí: el orden es por fecha descendente y lo
 * que se añade aparece al principio, no en medio de lo que se estaba leyendo.
 */
export async function paginarEjecuciones(
  filtro: FiltroEjecuciones & { page?: number; pageSize?: number } = {},
): Promise<PaginaEjecuciones> {
  const page = Math.max(1, filtro.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filtro.pageSize ?? 20));
  const where = dondeDe(filtro);

  const [total, data] = await Promise.all([
    prisma.auditoriaEjecucion.count({ where }),
    prisma.auditoriaEjecucion.findMany({
      where,
      orderBy: { fechaInicio: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    page,
    pageSize,
    total,
    totalPaginas: Math.max(1, Math.ceil(total / pageSize)),
    data,
  };
}

export async function obtenerEjecucion(id: number) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, "Id de ejecución inválido");
  }
  const fila = await prisma.auditoriaEjecucion.findUnique({ where: { id } });
  if (!fila) throw new AppError(404, `Ejecución ${id} no encontrada`);
  return {
    ...fila,
    /** Cuánto duró, en segundos. Nulo mientras sigue abierta. */
    duracionSegundos:
      fila.fechaFin === null
        ? null
        : Math.round((fila.fechaFin.getTime() - fila.fechaInicio.getTime()) / 100) / 10,
  };
}
