import { Prisma, TipoMovimiento, OrigenMovimiento } from "@prisma/client";
import { prisma, TX_OPTS, type ClienteTx } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";
import { AppError } from "../utils/errors";
import { UMBRALES, type UmbralesAlertas } from "./lib/alertas.config";
import type { ActorAutenticado } from "./lib/actor";
import {
  LIMITES,
  LIMITES_OPERATIVOS,
  type LimitesEjecucion,
  type ModoEjecucion,
  type Advertencia,
} from "./lib/limites";
import {
  resolverActorId,
  iniciarEjecucion,
  finalizarEjecucion,
  estadoSegunResultado,
  ACTOR_SISTEMA,
  type Actor,
} from "./auditoria.service";

/**
 * Ejecución de traslados entre sedes.
 *
 * Aquí el sistema deja de recomendar y empieza a mover mercancía. Todo lo que
 * sigue está escrito con esa idea delante: cada traslado modifica dos celdas de
 * inventario reales y deja dos asientos en el ledger, y un error no produce un
 * mensaje feo sino stock que no está donde el sistema cree.
 *
 * ── Las tres garantías ───────────────────────────────────────────────────────
 *
 * 1. **Atomicidad.** La salida, la entrada, el documento y los dos asientos
 *    ocurren en una transacción. No existe el estado intermedio en el que unas
 *    unidades salieron de una sede y no llegaron a la otra.
 *
 * 2. **Nada se ejecuta contra cifras viejas.** La cantidad que la recomendación
 *    sugirió puede tener horas, y en ese rato la sede origen ha seguido
 *    vendiendo. Todo se revalida DENTRO de la transacción, contra el stock del
 *    momento; la recomendación solo dice qué producto, entre qué sedes y cuánto
 *    como máximo.
 *
 * 3. **El origen no se queda en quiebre.** Balanceo solo propone sedes que
 *    pueden ceder sin bajar de `diasCoberturaMinima`, pero eso se comprobó
 *    cuando se generó la recomendación. Se vuelve a comprobar al ejecutar,
 *    porque resolver un quiebre creando otro es la forma más rápida de que
 *    nadie vuelva a confiar en los traslados automáticos.
 *
 * ── Lo que este servicio NO hace ─────────────────────────────────────────────
 *
 * No compra, no recibe mercancía, no toca precios. Y no ejecuta traslados
 * parciales: si el origen ya no tiene lo que hacía falta, la recomendación se
 * queda como estaba y se recalculará en la siguiente pasada con cifras frescas.
 * Mover la mitad de lo necesario dejaría dos sedes a medias y una alerta que no
 * se cierra.
 */

// ── Mensajes ─────────────────────────────────────────────────────────────────

/**
 * El 409 de concurrencia, con el mismo texto que `processVenta` y
 * `recibirOrdenCompra`. Quien pierde la carrera debe recibir la misma respuesta
 * venga de donde venga.
 */
export const CONFLICTO_TRASLADO =
  "El stock cambió mientras se ejecutaba el traslado. Vuelve a intentarlo.";

/**
 * Error interno que revierte la transaccion de una simulacion.
 *
 * ── Por que se simula lanzando un error ──────────────────────────────────────
 *
 * Porque es la unica forma de que la simulacion recorra EXACTAMENTE el mismo
 * camino que la ejecucion real. Un modo simulacion que sigue una rama distinta
 * deja de predecir lo que va a pasar, que es su unica razon de ser: comprobaria
 * unas cosas y no otras, y el dia que difiriera nadie se enteraria.
 *
 * Asi que la simulacion hace el traslado de verdad —mismas lecturas, mismas
 * validaciones, mismo bloqueo optimista, mismas escrituras— y al final lanza
 * esto. PostgreSQL revierte la transaccion entera y no queda ni rastro. Lo que
 * se informa no es una estimacion paralela: es lo que literalmente acaba de
 * ocurrir dentro de una transaccion que luego se deshizo.
 *
 * El resultado viaja en el propio error porque es la unica manera de sacar un
 * valor de una transaccion que se aborta.
 */
class SimulacionCompletada extends Error {
  constructor(readonly resultado: Movimiento) {
    super("simulación completada");
    this.name = "SimulacionCompletada";
  }
}

// ── Tipos ────────────────────────────────────────────────────────────────────

export interface OpcionesEjecucion {
  /**
   * Cuántos traslados como máximo se ejecutan en una pasada.
   *
   * No es una optimización: es un freno. Esta es la primera pieza del sistema
   * que mueve mercancía sola, y una corrida que ejecutara doscientos traslados
   * de golpe sería muy difícil de revisar y aún más de deshacer. Con un tope
   * bajo, cada pasada es auditable y la siguiente parte de datos ya
   * recalculados.
   */
  limite?: number;
  /** Snapshot de quién lo origina; va al documento y al ledger. */
  actor?: string;
  usuarioId?: number;
  umbrales?: UmbralesAlertas;
  /**
   * Si true, nada se escribe: cada traslado se ejecuta dentro de una
   * transacción que después se revierte, y se informa de lo que habría pasado.
   */
  modoSimulacion?: boolean;
  /** Topes de la corrida. */
  limites?: LimitesEjecucion;
  /** Quién lanza la corrida, para el registro de auditoría. */
  auditor?: Actor;
}

export interface ResultadoTraslado {
  recomendacionId: number;
  ok: boolean;
  trasladoId?: number;
  cantidad?: number;
  /** Valor en pesos de la mercancía movida. */
  valor?: number;
  productoId?: number;
  sucursalOrigenId?: number;
  sucursalDestinoId?: number;
  /** Por qué no se ejecutó, cuando no se ejecutó. */
  motivo?: string;
  /** true cuando se agotaron los reintentos por conflicto de versión. */
  fallida?: boolean;
  /** true cuando espera la firma de una persona. */
  requiereAprobacion?: boolean;
}

export interface ResumenEjecucion {
  modo: ModoEjecucion;
  /** Id del registro de auditoría de esta corrida. */
  auditoriaId?: number;
  candidatas: number;
  ejecutados: number;
  omitidos: number;
  fallidos: number;
  /** Traslados creados a la espera de que alguien los autorice. */
  pendientesAprobacion: number;
  unidadesMovidas: number;
  /** Valor en pesos de todo lo movido en la corrida. */
  valorTotalMovido: number;
  alertasResueltas: number;
  /** Lo que quien revise la corrida tiene que saber sin abrir la base. */
  advertencias: Advertencia[];
  detalle: ResultadoTraslado[];
  /**
   * En simulación, la lista de lo que se habría ejecutado. Es el mismo conjunto
   * que `detalle` filtrado a los que salieron bien, pero con nombre propio
   * porque es lo que se lee primero al revisar una simulación.
   */
  trasladosSimulados?: ResultadoTraslado[];
}

/** Lo que produce un traslado, real o simulado. */
interface Movimiento {
  trasladoId: number;
  cantidad: number;
  /** Valor en pesos de la mercancía movida. */
  valor: number;
  /**
   * Si tras el traslado la sede de destino alcanza su cobertura mínima.
   *
   * Se decide DENTRO de la transacción, con el stock ya actualizado. Fuera no
   * se podría: en una simulación la transacción se revierte, así que mirar
   * después daría siempre que no, y el informe perdería justo lo que hace útil
   * simular —saber qué problemas se arreglarían—.
   */
  destinoCubierto: boolean;
}

/** Lo que hace falta saber de una celda para moverla con seguridad. */
interface Celda {
  id: number;
  cantidad: number;
  reservada: number;
  cuarentena: number;
  version: number;
}

const disponible = (c: Celda) => c.cantidad - c.reservada - c.cuarentena;

// ── Validación ───────────────────────────────────────────────────────────────

export interface EntradaTraslado {
  productoId: number | null;
  sucursalOrigenId: number | null;
  sucursalDestinoId: number | null;
  cantidadSugerida: number | null;
}

/**
 * Comprueba la forma de la petición, sin tocar la base.
 *
 * Se separa de la validación de stock a propósito: esto detecta recomendaciones
 * mal construidas —un traslado sin origen, una cantidad de cero, una sede a sí
 * misma— que son errores de programación, no situaciones de negocio. Devuelve
 * el motivo en vez de lanzar porque el ejecutor procesa una lista y una
 * recomendación rota no puede detener a las demás.
 */
export function validarTraslado(t: EntradaTraslado): string | null {
  if (t.productoId === null) return "la recomendación no indica producto";
  if (t.sucursalOrigenId === null) return "la recomendación no indica sede de origen";
  if (t.sucursalDestinoId === null) return "la recomendación no indica sede de destino";
  if (t.sucursalOrigenId === t.sucursalDestinoId) {
    return "el origen y el destino son la misma sede";
  }
  if (t.cantidadSugerida === null || t.cantidadSugerida <= 0) {
    return "la cantidad sugerida no es un número positivo";
  }
  if (!Number.isInteger(t.cantidadSugerida)) {
    return "la cantidad sugerida no es un número entero de unidades";
  }
  return null;
}

/**
 * Demanda diaria del producto en una sede, con la ventana de los umbrales.
 *
 * Se consulta dentro de la transacción para que la comprobación de cobertura
 * use exactamente las mismas ventas que verá cualquier otra lectura de esa
 * transacción.
 */
async function demandaDiaria(
  tx: ClienteTx,
  productoId: number,
  sucursalId: number,
  cfg: UmbralesAlertas,
): Promise<number> {
  const org = orgParaSql("demandaDiaria");
  const filas = await tx.$queryRaw<{ diaria: number }[]>`
    SELECT COALESCE(SUM(cantidad), 0)::float8 / ${cfg.ventanaDemandaDias} AS diaria
    FROM "Venta"
    WHERE "productoId" = ${productoId}
      AND "sucursalId" = ${sucursalId}
      AND "createdAt" >= NOW() - (${cfg.ventanaDemandaDias} || ' days')::interval
      AND "organizationId" = ${org}
  `;
  return filas[0]?.diaria ?? 0;
}

// ── Ejecución de un traslado ─────────────────────────────────────────────────

interface Recomendable extends EntradaTraslado {
  id: number;
  alertaId: number | null;
  evidencia: Prisma.JsonValue;
}

/**
 * Mueve las unidades, en una sola transacción.
 *
 * ── Por qué `updateMany` y no `update` ───────────────────────────────────────
 *
 * Porque `updateMany` devuelve `count`, y un `count` de cero significa que la
 * fila ya no tiene la versión que leímos: alguien la cambió entre la lectura y
 * la escritura. Con `update` la actualización se aplicaría igualmente sobre el
 * valor nuevo y el traslado se ejecutaría sobre un stock que ya no existe. Es
 * el mismo patrón de `processVenta` y `recibirOrdenCompra`.
 *
 * ── Por qué el destino puede no existir ──────────────────────────────────────
 *
 * Es la primera vez que esa sede tiene ese producto. Se crea la celda; un P2002
 * en ese `create` significa que otra transacción la creó en el intervalo, que
 * es un conflicto de concurrencia y no un error de datos.
 */
async function moverUnidades(
  rec: Recomendable,
  cfg: UmbralesAlertas,
  actor: string,
  usuarioId: number | undefined,
  simular: boolean,
  /**
   * Documento que ya existe y hay que completar, en vez de crear uno nuevo.
   *
   * Lo usa la aprobación: el traslado que esperaba firma ya es el documento de
   * esta operación. Crear otro dejaría dos filas para un solo movimiento —una
   * COMPLETADA sin asientos y otra con ellos— y romperia la invariante de que
   * todo traslado completado tiene exactamente dos asientos que se anulan.
   */
  trasladoExistente?: number,
): Promise<Movimiento> {
  const productoId = rec.productoId!;
  const origenId = rec.sucursalOrigenId!;
  const destinoId = rec.sucursalDestinoId!;
  const pedidas = rec.cantidadSugerida!;

  return prisma.$transaction(async (tx) => {
    const origen = await tx.inventario.findUnique({
      where: { sucursalId_productoId: { sucursalId: origenId, productoId } },
      select: { id: true, cantidad: true, reservada: true, cuarentena: true, version: true },
    });
    if (!origen) {
      throw new AppError(409, "La sede de origen ya no tiene ese producto en inventario");
    }

    // ── La garantía que no puede saltarse ────────────────────────────────────
    //
    // Entre que se propuso el traslado y ahora, el origen ha seguido vendiendo.
    // Ceder unidades que ya no le sobran convertiría a la sede que ayudaba en
    // la siguiente sede con quiebre.
    const diaria = await demandaDiaria(tx, productoId, origenId, cfg);
    const colchon = Math.ceil(diaria * cfg.diasCoberturaMinima);
    const cedible = disponible(origen) - colchon;
    if (cedible < pedidas) {
      throw new AppError(
        409,
        `La sede de origen ya no puede ceder ${pedidas} unidades sin bajar de ` +
          `${cfg.diasCoberturaMinima} días de cobertura`,
      );
    }

    // ── Salida ───────────────────────────────────────────────────────────────
    const salida = await tx.inventario.updateMany({
      where: { id: origen.id, version: origen.version, cantidad: { gte: pedidas } },
      data: { cantidad: { decrement: pedidas }, version: { increment: 1 } },
    });
    if (salida.count === 0) throw new AppError(409, CONFLICTO_TRASLADO);

    // ── Entrada ──────────────────────────────────────────────────────────────
    const destino = await tx.inventario.findUnique({
      where: { sucursalId_productoId: { sucursalId: destinoId, productoId } },
      select: { id: true, cantidad: true, version: true },
    });

    let cantidadAntesDestino: number;
    if (destino) {
      cantidadAntesDestino = destino.cantidad;
      const entrada = await tx.inventario.updateMany({
        where: { id: destino.id, version: destino.version },
        data: { cantidad: { increment: pedidas }, version: { increment: 1 } },
      });
      if (entrada.count === 0) throw new AppError(409, CONFLICTO_TRASLADO);
    } else {
      cantidadAntesDestino = 0;
      try {
        await tx.inventario.create({
          data: { sucursalId: destinoId, productoId, cantidad: pedidas, version: 1 },
        });
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2002"
        ) {
          throw new AppError(409, CONFLICTO_TRASLADO);
        }
        throw e;
      }
    }

    // ── El documento ─────────────────────────────────────────────────────────
    //
    // El valor se congela aqui: cantidad x costo del producto EN ESTE MOMENTO.
    // Recalcularlo manana daria otra cifra y el historico de aprobaciones
    // dejaria de cuadrar con lo que se aprobo.
    const producto = await tx.producto.findUniqueOrThrow({
      where: { id: productoId },
      select: { costo: true },
    });
    const valor = Math.round(pedidas * producto.costo * 100) / 100;

    const traslado = trasladoExistente
      ? await tx.traslado.update({
          where: { id: trasladoExistente },
          data: {
            estado: "COMPLETADO",
            requiereAprobacion: false,
            cantidad: pedidas,
            valorEstimado: valor,
            motivo: `Aprobado y ejecutado por ${actor}`,
          },
        })
      : await tx.traslado.create({
          data: {
            estado: "COMPLETADO",
            sucursalOrigenId: origenId,
            sucursalDestinoId: destinoId,
            productoId,
            cantidad: pedidas,
            valorEstimado: valor,
            actor,
          },
        });

    // ── Los dos asientos ─────────────────────────────────────────────────────
    //
    // Van vinculados por `entidadTipo`/`entidadId`, que existen desde el Bloque
    // 1A justo para esto. Los dos mueven `cantidad`, así que los dos entran en
    // la reconciliación del stock físico y sus deltas se anulan entre sí: un
    // traslado no crea ni destruye unidades, solo las cambia de sitio.
    const comun = {
      motivo: `Traslado automático #${traslado.id}`,
      actor,
      usuarioId,
      origen: OrigenMovimiento.SISTEMA,
      entidadTipo: "TRASLADO",
      entidadId: traslado.id,
      campoAfectado: "cantidad",
    };
    await tx.movimientoInventario.createMany({
      data: [
        {
          ...comun,
          productoId,
          sucursalId: origenId,
          tipo: TipoMovimiento.TRASLADO_SALIDA,
          cantidadAntes: origen.cantidad,
          delta: -pedidas,
          cantidadDespues: origen.cantidad - pedidas,
        },
        {
          ...comun,
          productoId,
          sucursalId: destinoId,
          tipo: TipoMovimiento.TRASLADO_ENTRADA,
          cantidadAntes: cantidadAntesDestino,
          delta: pedidas,
          cantidadDespues: cantidadAntesDestino + pedidas,
        },
      ],
    });

    // ── La recomendación queda cerrada y apuntando a lo que se hizo ──────────
    const evidencia =
      rec.evidencia !== null && typeof rec.evidencia === "object" && !Array.isArray(rec.evidencia)
        ? { ...(rec.evidencia as Record<string, unknown>) }
        : {};
    evidencia.ejecucion = {
      fecha: new Date().toISOString().slice(0, 10),
      trasladoId: traslado.id,
      unidades: pedidas,
      disponibleOrigenAntes: disponible(origen),
      colchonOrigen: colchon,
    };
    await tx.recomendacion.update({
      where: { id: rec.id },
      data: {
        estado: "APLICADA",
        aplicadaEn: new Date(),
        trasladoId: traslado.id,
        evidencia: evidencia as Prisma.InputJsonValue,
      },
    });

    // ── ¿Queda arreglado el destino? ─────────────────────────────────────────
    const diariaDestino = await demandaDiaria(tx, productoId, destinoId, cfg);
    const disponibleDestino = cantidadAntesDestino + pedidas;
    const destinoCubierto =
      diariaDestino <= 0 ||
      disponibleDestino / diariaDestino >= cfg.diasCoberturaMinima;

    const resultado: Movimiento = {
      trasladoId: traslado.id,
      cantidad: pedidas,
      valor,
      destinoCubierto,
    };

    if (simular) {
      // Todo lo de arriba ocurrió de verdad; esto lo deshace. La simulación no
      // adivina lo que pasaría: lo hace y lo revierte.
      throw new SimulacionCompletada(resultado);
    }
    return resultado;
  }, TX_OPTS).catch((e) => {
    // La transacción se abortó a propósito: el resultado viaja en el error.
    if (e instanceof SimulacionCompletada) return e.resultado;
    throw e;
  });
}

// ── Cierre de la alerta que lo motivó ────────────────────────────────────────

/**
 * Cierra la alerta si el traslado resolvió lo que la originó.
 *
 * ── Por qué RESUELTA y no NO_APLICA ──────────────────────────────────────────
 *
 * `NO_APLICA` significa que el problema desapareció sin que nadie hiciera nada.
 * Aquí sí se hizo algo: se movieron unidades a propósito para arreglarlo.
 * Marcarlo `NO_APLICA` haría que la métrica de "cuántas alertas se atendieron
 * de verdad" contara como suerte lo que fue trabajo del sistema.
 *
 * Solo se cierra si el problema DE VERDAD se resolvió. Un traslado puede cubrir
 * parte de la necesidad y dejar la sede todavía por debajo del mínimo: en ese
 * caso la alerta sigue abierta, con sus cifras actualizadas en la próxima
 * detección.
 */
async function cerrarAlertaSiProcede(
  alertaId: number,
  cfg: UmbralesAlertas,
): Promise<boolean> {
  const alerta = await prisma.alerta.findUnique({
    where: { id: alertaId },
    select: {
      id: true, estado: true, notas: true, evidencia: true,
      productoId: true, sucursalId: true,
    },
  });
  // Si alguien la está atendiendo, que la cierre esa persona: puede estar a
  // mitad de algo que el sistema no ve.
  if (!alerta || alerta.estado !== "NUEVA") return false;
  if (alerta.productoId === null || alerta.sucursalId === null) return false;

  const org = orgParaSql("sigueEnQuiebre");
  const filas = await prisma.$queryRaw<{ disponible: number; diaria: number }[]>`
    SELECT (i.cantidad - i.reservada - i.cuarentena)::float8 AS disponible,
           COALESCE((
             SELECT SUM(v.cantidad) FROM "Venta" v
             WHERE v."productoId" = i."productoId"
               AND v."sucursalId" = i."sucursalId"
               AND v."createdAt" >= NOW() - (${cfg.ventanaDemandaDias} || ' days')::interval
               AND v."organizationId" = ${org}
           ), 0)::float8 / ${cfg.ventanaDemandaDias} AS diaria
    FROM "Inventario" i
    WHERE i."productoId" = ${alerta.productoId} AND i."sucursalId" = ${alerta.sucursalId}
      AND i."organizationId" = ${org}
  `;
  const f = filas[0];
  if (!f) return false;

  // Sin demanda no hay quiebre posible; con demanda, la cobertura tiene que
  // haber subido por encima del mínimo.
  const cubierto = f.diaria <= 0 || f.disponible / f.diaria >= cfg.diasCoberturaMinima;
  if (!cubierto) return false;

  const evidencia =
    alerta.evidencia !== null && typeof alerta.evidencia === "object" && !Array.isArray(alerta.evidencia)
      ? { ...(alerta.evidencia as Record<string, unknown>) }
      : {};
  const fecha = new Date().toISOString().slice(0, 10);
  evidencia.resueltaPorTraslado = {
    fecha,
    disponible: f.disponible,
    demandaDiaria: +f.diaria.toFixed(3),
  };

  await prisma.alerta.update({
    where: { id: alerta.id },
    data: {
      estado: "RESUELTA",
      resueltaEn: new Date(),
      evidencia: evidencia as Prisma.InputJsonValue,
      notas:
        `Resuelta el ${fecha} por un traslado automático.` +
        (alerta.notas && alerta.notas.trim() ? ` ${alerta.notas}` : ""),
    },
  });
  return true;
}

/**
 * La única puerta por la que entra una corrida pedida por HTTP.
 *
 * ── Por qué existe esta función pudiendo llamar al ejecutor ──────────────────
 *
 * Porque su firma no tiene dónde poner unos límites ni una identidad libre. Un
 * controlador solo puede pasar el actor de la sesión y el modo; si mañana
 * alguien intentara aflojar un tope desde el cuerpo de la petición, no
 * encontraría el parámetro y TypeScript lo pararía antes de compilar.
 *
 * `ejecutarTrasladosAutomaticos` conserva sus opciones completas —incluida la
 * inyección de topes— porque las pruebas necesitan estrechar los límites para
 * comprobar que frenan. Esa puerta sigue abierta hacia dentro y cerrada hacia
 * fuera, que es la única forma de que la política sea del servidor y a la vez
 * verificable.
 *
 * ── Identidad ───────────────────────────────────────────────────────────────
 *
 * El correo va al documento, al ledger y al registro de auditoría. El id va
 * solo donde hay clave foránea, y como `ActorAutenticado.id` puede ser nulo
 * —token válido de una cuenta dada de baja—, esa ausencia se propaga sin
 * romper nada: la identidad legible se conserva igual.
 */
export async function correrTraslados(
  actor: ActorAutenticado,
  modo: ModoEjecucion,
): Promise<ResumenEjecucion> {
  return ejecutarTrasladosAutomaticos({
    modoSimulacion: modo === "SIMULACION",
    limites: LIMITES_OPERATIVOS,
    actor: actor.email,
    usuarioId: actor.id ?? undefined,
    auditor: { actorId: actor.id ?? undefined, actorEmail: actor.email },
  });
}

// ── Orquestación ─────────────────────────────────────────────────────────────

/**
 * Ejecuta los traslados pendientes del tablero.
 *
 * ── Sobre el reintento ───────────────────────────────────────────────────────
 *
 * Un conflicto de versión es transitorio por naturaleza: alguien vendió o
 * ajustó esa celda en el instante equivocado. Se reintenta UNA vez, porque el
 * segundo intento ya lee el stock nuevo y suele bastar. Si vuelve a fallar, la
 * recomendación queda FALLIDA en vez de reintentarse en bucle: un fallo que se
 * repite en silencio es indistinguible de una acción que nunca se ejecuta, y
 * nadie se entera de que hay algo atascado.
 *
 * Las que no pasan la validación NO quedan FALLIDA: no ha fallado nada, la
 * premisa cambió. Se quedan como estaban y la siguiente detección las
 * recalculará con cifras frescas.
 */
export async function ejecutarTrasladosAutomaticos(
  opts: OpcionesEjecucion = {},
): Promise<ResumenEjecucion> {
  const cfg = opts.umbrales ?? UMBRALES;
  const topes = opts.limites ?? LIMITES;
  const actor = opts.actor ?? "sistema";
  const simular = opts.modoSimulacion === true;
  const modo: ModoEjecucion = simular ? "SIMULACION" : "REAL";
  const limite = Math.min(
    topes.maxTrasladosPorCorrida,
    Math.max(1, opts.limite ?? topes.maxTrasladosPorCorrida),
  );

  const auditor: Actor = opts.auditor ?? { actorEmail: ACTOR_SISTEMA };
  // La fila se abre ANTES de tocar nada: si el proceso muere a mitad, queda con
  // `fechaFin` nula, y esa fila abierta es la senal de que algo no termino.
  const auditoriaId = await iniciarEjecucion(modo, auditor);

  const resumen: ResumenEjecucion = {
    modo,
    auditoriaId,
    candidatas: 0,
    ejecutados: 0,
    omitidos: 0,
    fallidos: 0,
    pendientesAprobacion: 0,
    unidadesMovidas: 0,
    valorTotalMovido: 0,
    alertasResueltas: 0,
    advertencias: [],
    detalle: [],
  };

  try {
    // Se resuelve una vez por corrida, no por traslado: si la cuenta del token
    // ya no existe, el asiento del ledger se queda sin `usuarioId` en vez de
    // tumbar la ejecución por una clave foránea. El `actor` de texto conserva
    // la identidad.
    const usuarioLedger = (await resolverActorId(opts.usuarioId)) ?? undefined;

    const candidatas = await prisma.recomendacion.findMany({
      where: { tipo: "TRASLADO", estado: "NUEVA" },
      orderBy: [{ puntuacion: "desc" }, { id: "asc" }],
      take: limite,
      select: {
        id: true, productoId: true, sucursalOrigenId: true, sucursalDestinoId: true,
        cantidadSugerida: true, alertaId: true, evidencia: true, valorEstimado: true,
      },
    });
    resumen.candidatas = candidatas.length;

    for (const rec of candidatas) {
      const invalida = validarTraslado(rec);
      if (invalida) {
        if (!simular) await anotarOmision(rec, invalida);
        resumen.omitidos++;
        resumen.advertencias.push({
          tipo: "VALIDACION", mensaje: invalida, recomendacionId: rec.id,
        });
        resumen.detalle.push({ recomendacionId: rec.id, ok: false, motivo: invalida });
        continue;
      }

      // ── Los dos topes de valor ───────────────────────────────────────────
      //
      // Se miran ANTES de abrir la transaccion, con el valor que la
      // recomendacion trae calculado. Consultar el costo de cada producto aqui
      // seria el N+1 que este proyecto ya ha pagado caro tres veces.
      const valor = rec.valorEstimado ?? 0;

      if (valor > topes.maxValorPorTraslado) {
        const motivo =
          `mueve ${Math.round(valor).toLocaleString("es-CO")} pesos, por encima del ` +
          `maximo de ${topes.maxValorPorTraslado.toLocaleString("es-CO")} que puede ` +
          `ejecutarse sin autorizacion`;
        if (!simular) await dejarEnEsperaDeAprobacion(rec, valor, actor, motivo);
        resumen.pendientesAprobacion++;
        resumen.advertencias.push({
          tipo: "REQUIERE_APROBACION", mensaje: motivo, recomendacionId: rec.id,
        });
        resumen.detalle.push({
          recomendacionId: rec.id, ok: false, motivo,
          requiereAprobacion: true, valor,
          productoId: rec.productoId ?? undefined,
          sucursalOrigenId: rec.sucursalOrigenId ?? undefined,
          sucursalDestinoId: rec.sucursalDestinoId ?? undefined,
        });
        continue;
      }

      // El tope de la corrida se comprueba con lo ya movido acumulado, y en
      // cuanto el siguiente no cabe la corrida SE DETIENE. No se ejecuta "casi
      // todo y luego avisamos": lo que queda por revisar tiene que quedar
      // intacto para que alguien lo mire.
      if (resumen.valorTotalMovido + valor > topes.maxValorTotalMovido) {
        const motivo =
          `se alcanzo el tope de ${topes.maxValorTotalMovido.toLocaleString("es-CO")} ` +
          `pesos por corrida; el resto queda para la siguiente`;
        resumen.advertencias.push({
          tipo: "TOPE_DE_CORRIDA", mensaje: motivo, recomendacionId: rec.id,
        });
        break;
      }

      // ── Ejecucion, con un reintento ──────────────────────────────────────
      let ultimoError = "";
      let hecho: Movimiento | null = null;

      for (let intento = 1; intento <= 2 && !hecho; intento++) {
        try {
          hecho = await moverUnidades(rec, cfg, actor, usuarioLedger, simular);
        } catch (e) {
          ultimoError = e instanceof AppError ? e.message : "error inesperado";
          // Solo se reintenta el conflicto de concurrencia. Un origen sin stock
          // suficiente no mejora por repetir la operacion.
          const reintentable = e instanceof AppError && e.statusCode === 409 &&
            e.message === CONFLICTO_TRASLADO;
          if (!reintentable || intento === 2) break;
        }
      }

      if (hecho) {
        resumen.ejecutados++;
        resumen.unidadesMovidas += hecho.cantidad;
        resumen.valorTotalMovido =
          Math.round((resumen.valorTotalMovido + hecho.valor) * 100) / 100;
        resumen.detalle.push({
          recomendacionId: rec.id, ok: true,
          trasladoId: hecho.trasladoId, cantidad: hecho.cantidad, valor: hecho.valor,
          productoId: rec.productoId ?? undefined,
          sucursalOrigenId: rec.sucursalOrigenId ?? undefined,
          sucursalDestinoId: rec.sucursalDestinoId ?? undefined,
        });
        // `destinoCubierto` se decidio dentro de la transaccion, con el stock ya
        // movido: en simulacion no se podria saber de otro modo, porque ahi
        // fuera el traslado ya no existe.
        if (hecho.destinoCubierto && rec.alertaId !== null) {
          if (simular) resumen.alertasResueltas++;
          else if (await cerrarAlertaSiProcede(rec.alertaId, cfg)) resumen.alertasResueltas++;
        }
        continue;
      }

      // Se agotaron los intentos por conflicto: eso si es un fallo.
      if (ultimoError === CONFLICTO_TRASLADO) {
        if (!simular) await marcarFallida(rec, ultimoError);
        resumen.fallidos++;
        resumen.detalle.push({
          recomendacionId: rec.id, ok: false, motivo: ultimoError, fallida: true,
        });
      } else {
        if (!simular) await anotarOmision(rec, ultimoError);
        resumen.omitidos++;
        resumen.advertencias.push({
          tipo: /cobertura/.test(ultimoError) ? "STOCK_BAJO_EN_ORIGEN" : "VALIDACION",
          mensaje: ultimoError,
          recomendacionId: rec.id,
        });
        resumen.detalle.push({ recomendacionId: rec.id, ok: false, motivo: ultimoError });
      }
    }

    if (simular) resumen.trasladosSimulados = resumen.detalle.filter((d) => d.ok);

    await finalizarEjecucion(auditoriaId, {
      estado: estadoSegunResultado(resumen.ejecutados, resumen.fallidos),
      trasladosEjecutados: resumen.ejecutados,
      trasladosFallidos: resumen.fallidos,
      valorTotalMovido: resumen.valorTotalMovido,
    });
    return resumen;
  } catch (e) {
    // La auditoria tiene que sobrevivir a lo que sale mal: ese es justo el caso
    // en el que hace falta. Se cierra la fila y se relanza.
    await finalizarEjecucion(auditoriaId, {
      estado: "FALLIDO",
      trasladosEjecutados: resumen.ejecutados,
      trasladosFallidos: resumen.fallidos,
      valorTotalMovido: resumen.valorTotalMovido,
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
}

/**
 * Crea el traslado a la espera de que una persona lo autorice.
 *
 * ── Por que se crea la fila en vez de solo saltarlo ──────────────────────────
 *
 * Porque un traslado que espera firma es un documento, no un no-evento. Si solo
 * se anotara en la recomendacion, no habria nada que listar en "que esta
 * esperando mi autorizacion", y quien tuviera que firmarlo tendria que deducirlo
 * del tablero. Con la fila, la pregunta se responde con una consulta.
 *
 * La recomendacion queda EN_PROCESO: la accion esta en marcha, no terminada, y
 * asi el cierre automatico del Bloque 1B.2 no la retira mientras espera.
 */
async function dejarEnEsperaDeAprobacion(
  rec: Recomendable & { valorEstimado?: number },
  valor: number,
  actor: string,
  motivo: string,
): Promise<number | null> {
  // Si ya hay uno esperando por esta misma recomendacion no se crea otro: una
  // corrida diaria acumularia una fila identica cada dia.
  const yaEsperando = await prisma.traslado.findFirst({
    where: {
      estado: "PENDIENTE_APROBACION",
      productoId: rec.productoId!,
      sucursalOrigenId: rec.sucursalOrigenId!,
      sucursalDestinoId: rec.sucursalDestinoId!,
    },
    select: { id: true },
  });
  if (yaEsperando) return yaEsperando.id;

  return prisma.$transaction(async (tx) => {
    const traslado = await tx.traslado.create({
      data: {
        estado: "PENDIENTE_APROBACION",
        requiereAprobacion: true,
        sucursalOrigenId: rec.sucursalOrigenId!,
        sucursalDestinoId: rec.sucursalDestinoId!,
        productoId: rec.productoId!,
        cantidad: rec.cantidadSugerida!,
        valorEstimado: valor,
        motivo,
        actor,
      },
    });
    await tx.recomendacion.update({
      where: { id: rec.id },
      data: {
        estado: "EN_PROCESO",
        trasladoId: traslado.id,
        evidencia: conEjecucion(rec.evidencia, {
          esperaAprobacion: motivo,
          trasladoId: traslado.id,
          valorEstimado: valor,
        }),
      },
    });
    return traslado.id;
  }, TX_OPTS);
}

// ── Aprobación ───────────────────────────────────────────────────────────────

/**
 * Autoriza un traslado que estaba esperando firma y lo ejecuta.
 *
 * ── Por que esto es una funcion de servicio y no un endpoint ─────────────────
 *
 * Porque exponerlo por HTTP significa crear una ruta publica, y eso queda fuera
 * de lo autorizado en este bloque. Esta es la pieza que ese endpoint llamaria:
 * recibe quien aprueba, comprueba que el traslado sigue siendo valido y lo
 * ejecuta con las mismas garantias que cualquier otro.
 *
 * Se revalida TODO al aprobar, no se confia en lo que se calculo al proponerlo:
 * entre que se pidio la firma y que llego pueden haber pasado dias, y el stock
 * del origen ya no es el mismo.
 */
export async function aprobarTraslado(
  trasladoId: number,
  aprobador: Actor,
  opts: { umbrales?: UmbralesAlertas; usuarioId?: number } = {},
): Promise<ResumenEjecucion> {
  if (!Number.isInteger(trasladoId) || trasladoId <= 0) {
    throw new AppError(400, "Id de traslado inválido");
  }
  const cfg = opts.umbrales ?? UMBRALES;

  // Misma razón que en la corrida automática: una cuenta dada de baja no puede
  // impedir que se registre lo que hizo.
  const usuarioLedger = (await resolverActorId(opts.usuarioId)) ?? undefined;

  const traslado = await prisma.traslado.findUnique({ where: { id: trasladoId } });
  if (!traslado) throw new AppError(404, `Traslado ${trasladoId} no encontrado`);
  if (traslado.estado !== "PENDIENTE_APROBACION") {
    throw new AppError(
      409,
      `El traslado ${trasladoId} no está esperando aprobación (está en ${traslado.estado})`,
    );
  }

  const rec = await prisma.recomendacion.findFirst({
    where: { trasladoId },
    select: {
      id: true, productoId: true, sucursalOrigenId: true, sucursalDestinoId: true,
      cantidadSugerida: true, alertaId: true, evidencia: true,
    },
  });
  if (!rec) {
    throw new AppError(409, `El traslado ${trasladoId} ya no tiene recomendación asociada`);
  }

  const auditoriaId = await iniciarEjecucion("REAL", aprobador);
  const resumen: ResumenEjecucion = {
    modo: "REAL", auditoriaId, candidatas: 1, ejecutados: 0, omitidos: 0,
    fallidos: 0, pendientesAprobacion: 0, unidadesMovidas: 0, valorTotalMovido: 0,
    alertasResueltas: 0, advertencias: [], detalle: [],
  };

  try {
    // Se revalida contra el stock de HOY, no contra el del dia que se propuso,
    // y se completa EL MISMO documento que esperaba firma: es el documento de
    // esta operacion, no el borrador de otra.
    const hecho = await moverUnidades(
      rec, cfg, aprobador.actorEmail, usuarioLedger, false, trasladoId,
    );

    resumen.ejecutados = 1;
    resumen.unidadesMovidas = hecho.cantidad;
    resumen.valorTotalMovido = hecho.valor;
    resumen.detalle.push({
      recomendacionId: rec.id, ok: true,
      trasladoId: hecho.trasladoId, cantidad: hecho.cantidad, valor: hecho.valor,
    });
    if (hecho.destinoCubierto && rec.alertaId !== null &&
        (await cerrarAlertaSiProcede(rec.alertaId, cfg))) {
      resumen.alertasResueltas++;
    }

    await finalizarEjecucion(auditoriaId, {
      estado: "EXITOSO", trasladosEjecutados: 1, valorTotalMovido: hecho.valor,
    });
    return resumen;
  } catch (e) {
    const mensaje = e instanceof Error ? e.message : String(e);
    // El traslado sigue esperando: no se marca FALLIDO porque el problema puede
    // ser transitorio y la firma sigue siendo valida.
    await finalizarEjecucion(auditoriaId, {
      estado: "FALLIDO", trasladosFallidos: 1, error: mensaje,
    });
    throw e;
  }
}

/** Los traslados que esperan que alguien los autorice, de mayor valor a menor. */
export async function listarPendientesDeAprobacion(limite = 50) {
  return prisma.traslado.findMany({
    where: { estado: "PENDIENTE_APROBACION", requiereAprobacion: true },
    orderBy: [{ valorEstimado: "desc" }, { id: "asc" }],
    take: Math.min(200, Math.max(1, limite)),
  });
}

/** Anota por qué se saltó una recomendación, sin cambiarle el estado. */
async function anotarOmision(
  rec: { id: number; evidencia: Prisma.JsonValue },
  motivo: string,
): Promise<void> {
  await prisma.recomendacion.update({
    where: { id: rec.id },
    data: { evidencia: conEjecucion(rec.evidencia, { omitida: motivo }) },
  });
}

/** Marca la recomendación como fallida y deja constancia del motivo. */
async function marcarFallida(
  rec: { id: number; evidencia: Prisma.JsonValue },
  motivo: string,
): Promise<void> {
  await prisma.recomendacion.update({
    where: { id: rec.id },
    data: {
      estado: "FALLIDA",
      evidencia: conEjecucion(rec.evidencia, { error: motivo, intentos: 2 }),
    },
  });
}

/** Añade el bloque `ejecucion` a la evidencia conservando el resto. */
function conEjecucion(
  previa: Prisma.JsonValue,
  datos: Record<string, unknown>,
): Prisma.InputJsonValue {
  const base =
    previa !== null && typeof previa === "object" && !Array.isArray(previa)
      ? { ...(previa as Record<string, unknown>) }
      : {};
  base.ejecucion = { fecha: new Date().toISOString().slice(0, 10), ...datos };
  return base as Prisma.InputJsonValue;
}
