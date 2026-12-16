import { Prisma } from "@prisma/client";
import { prisma, TX_OPTS } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";
import { AppError } from "../utils/errors";
import type { ActorAutenticado } from "./lib/actor";
import {
  LIMITES,
  LIMITES_OPERATIVOS,
  type LimitesEjecucion,
  type ModoEjecucion,
  type Advertencia,
} from "./lib/limites";
import {
  iniciarEjecucion,
  finalizarEjecucion,
  estadoSegunResultado,
  ACTOR_SISTEMA,
  type Actor,
} from "./auditoria.service";

/**
 * Emisión automática de órdenes de compra desde el tablero.
 *
 * Cuando ninguna sede puede ceder unidades sin quedarse corta, Balanceo
 * propone comprar. Este servicio convierte esas propuestas en órdenes reales,
 * en estado PENDIENTE.
 *
 * ── Dónde se detiene, y por qué ──────────────────────────────────────────────
 *
 * Crea la orden y para. NO la recibe: recibir mercancía suma stock que no ha
 * llegado, y eso es una mentira contable que además dispararía la reconciliación
 * del ledger contra un inventario físico que no existe. La recepción la hace
 * una persona cuando la mercancía llega de verdad, con `recibirOrdenCompra`.
 *
 * Por eso la recomendación queda en EN_PROCESO y no en APLICADA: la acción está
 * en marcha, no terminada. Quien reciba la orden es quien puede darla por hecha.
 *
 * ── El problema del proveedor ────────────────────────────────────────────────
 *
 * El esquema no relaciona productos con proveedores: `Proveedor` solo se conecta
 * con `OrdenCompra`. Así que "el proveedor de este producto" solo puede
 * responderse mirando quién lo ha suministrado antes. Es una inferencia, no un
 * dato maestro, y se trata como tal: si un producto no se ha comprado nunca,
 * NO se elige un proveedor cualquiera —se deja la recomendación como está y se
 * anota por qué. Emitir una orden al proveedor equivocado cuesta bastante más
 * que no emitirla.
 */

// ── Tipos ────────────────────────────────────────────────────────────────────

export interface OpcionesReposicion {
  /** Tope de órdenes por pasada. El mismo freno que en los traslados. */
  limite?: number;
  actor?: string;
  /**
   * Si true no se emite ninguna orden: cada una se crea dentro de una
   * transacción que después se revierte, y se informa de lo que habría pasado.
   */
  modoSimulacion?: boolean;
  limites?: LimitesEjecucion;
  /** Quién lanza la corrida, para el registro de auditoría. */
  auditor?: Actor;
}

export interface ResultadoReposicion {
  recomendacionId: number;
  ok: boolean;
  ordenCompraId?: number;
  cantidad?: number;
  /** Valor en pesos de la compra. */
  valor?: number;
  productoId?: number;
  proveedorId?: number;
  sucursalDestinoId?: number;
  motivo?: string;
}

export interface ResumenReposicion {
  modo: ModoEjecucion;
  /** Id del registro de auditoría de esta corrida. */
  auditoriaId?: number;
  candidatas: number;
  ordenesCreadas: number;
  omitidas: number;
  unidadesPedidas: number;
  /** Valor en pesos de todo lo comprado en la corrida. */
  valorTotalMovido: number;
  advertencias: Advertencia[];
  detalle: ResultadoReposicion[];
  /** En simulación, las órdenes que se habrían creado. */
  ordenesSimuladas?: ResultadoReposicion[];
}

/**
 * Error interno que revierte la transaccion de una simulacion.
 *
 * Misma idea que en los traslados: la simulacion emite la orden de verdad
 * —mismas validaciones, mismas escrituras— y luego la deshace. Un modo
 * simulacion que sigue una rama distinta deja de predecir lo que va a pasar,
 * que es su unica razon de ser.
 */
class SimulacionCompletada extends Error {
  constructor(readonly resultado: { ordenCompraId: number; cantidad: number; valor: number }) {
    super("simulación completada");
    this.name = "SimulacionCompletada";
  }
}

export interface EntradaReposicion {
  productoId: number | null;
  sucursalDestinoId: number | null;
  cantidadSugerida: number | null;
}

// ── Validación ───────────────────────────────────────────────────────────────

/**
 * Comprueba la forma de la petición, sin tocar la base.
 *
 * Devuelve el motivo en vez de lanzar: el ejecutor procesa una lista y una
 * recomendación mal formada no puede detener a las demás.
 */
export function validarReposicion(r: EntradaReposicion): string | null {
  if (r.productoId === null) return "la recomendación no indica producto";
  if (r.sucursalDestinoId === null) return "la recomendación no indica sede de destino";
  if (r.cantidadSugerida === null || r.cantidadSugerida <= 0) {
    return "la cantidad sugerida no es un número positivo";
  }
  if (!Number.isInteger(r.cantidadSugerida)) {
    return "la cantidad sugerida no es un número entero de unidades";
  }
  return null;
}

export interface ProveedorInferido {
  proveedorId: number;
  costoUnitario: number;
  /** Cuántas compras respaldan la elección. */
  compras: number;
}

/**
 * Quién ha suministrado este producto antes.
 *
 * Se queda con el proveedor de la compra MÁS RECIENTE, no con el más frecuente:
 * un proveedor con el que se trabajó mucho hace tres años y con el que ya no se
 * trabaja ganaría por volumen histórico y perdería contra la realidad.
 *
 * El costo sale de esa misma compra —el último precio pagado de verdad—, no del
 * catálogo. `Producto.costo` es un costo de referencia que alguien puede haber
 * editado a mano; lo que se pagó consta en `DetalleCompra`. Si no hay historial
 * no se devuelve nada, y la reposición se salta.
 */
export async function proveedorDelProducto(
  productoId: number,
): Promise<ProveedorInferido | null> {
  const org = orgParaSql("ultimoProveedorDe");
  const filas = await prisma.$queryRaw<
    { proveedorId: number; costoUnitario: number; compras: number }[]
  >`
    SELECT o."proveedorId",
           d."costoUnitario"::float8 AS "costoUnitario",
           (SELECT COUNT(*)::int
              FROM "DetalleCompra" d2
              JOIN "OrdenCompra" o2 ON o2.id = d2."ordenCompraId"
                   AND o2."organizationId" = ${org}
             WHERE d2."productoId" = ${productoId}
               AND o2."proveedorId" = o."proveedorId"
               AND d2."organizationId" = ${org}) AS compras
    FROM "DetalleCompra" d
    JOIN "OrdenCompra" o ON o.id = d."ordenCompraId"
         AND o."organizationId" = ${org}
    WHERE d."productoId" = ${productoId}
      AND o.estado <> 'CANCELADA'
      AND d."organizationId" = ${org}
    ORDER BY o."createdAt" DESC, o.id DESC
    LIMIT 1
  `;
  return filas[0] ?? null;
}

// ── Ejecución ────────────────────────────────────────────────────────────────

interface Reponible extends EntradaReposicion {
  id: number;
  evidencia: Prisma.JsonValue;
}

/**
 * Crea la orden y deja la recomendación apuntando a ella.
 *
 * Va en transacción aunque sean dos escrituras sencillas: una orden emitida
 * cuya recomendación no la referencia es una orden huérfana que nadie
 * relacionará nunca con el problema que la motivó, y al revés una recomendación
 * que apunta a una orden inexistente rompe la auditoría.
 */
async function emitirOrden(
  rec: Reponible,
  proveedor: ProveedorInferido,
  actor: string,
  simular: boolean,
): Promise<{ ordenCompraId: number; cantidad: number; valor: number }> {
  const productoId = rec.productoId!;
  const sucursalId = rec.sucursalDestinoId!;
  const cantidad = rec.cantidadSugerida!;
  const valor = Math.round(cantidad * proveedor.costoUnitario * 100) / 100;

  return prisma.$transaction(async (tx) => {
    const orden = await tx.ordenCompra.create({
      data: {
        proveedorId: proveedor.proveedorId,
        sucursalId,
        // PENDIENTE es el valor por defecto del enum; se deja explícito porque
        // es la mitad del contrato de este servicio.
        estado: "PENDIENTE",
        total: valor,
        detalles: {
          create: [{ productoId, cantidad, costoUnitario: proveedor.costoUnitario }],
        },
      },
    });

    const base =
      rec.evidencia !== null && typeof rec.evidencia === "object" && !Array.isArray(rec.evidencia)
        ? { ...(rec.evidencia as Record<string, unknown>) }
        : {};
    base.ejecucion = {
      fecha: new Date().toISOString().slice(0, 10),
      ordenCompraId: orden.id,
      unidades: cantidad,
      costoUnitario: proveedor.costoUnitario,
      // Se guarda de dónde salió el proveedor: es una inferencia del historial,
      // no un dato maestro, y quien revise la orden debe poder saberlo.
      proveedorInferidoDe: `${proveedor.compras} compras previas del producto`,
      actor,
    };

    await tx.recomendacion.update({
      where: { id: rec.id },
      data: {
        // EN_PROCESO y no APLICADA: la orden está emitida, la mercancía no ha
        // llegado. La cierra quien la reciba.
        estado: "EN_PROCESO",
        ordenCompraId: orden.id,
        evidencia: base as Prisma.InputJsonValue,
      },
    });

    const resultado = { ordenCompraId: orden.id, cantidad, valor };
    if (simular) {
      // Todo lo de arriba ocurrió; esto lo deshace.
      throw new SimulacionCompletada(resultado);
    }
    return resultado;
  }, TX_OPTS).catch((e) => {
    if (e instanceof SimulacionCompletada) return e.resultado;
    throw e;
  });
}

/**
 * Emite las órdenes de compra pendientes del tablero.
 *
 * Nada aquí queda FALLIDA: no hay concurrencia que perder. Crear una orden no
 * compite con nadie por una fila de inventario, así que lo único que puede
 * pasar es que falten datos —cantidad inválida, producto sin historial de
 * compras— y eso no es un fallo del sistema sino una premisa que no se cumple.
 * Se anota y se sigue.
 */
/**
 * La única puerta por la que entra una corrida de compras pedida por HTTP.
 *
 * Misma idea que en los traslados: la firma no admite ni topes ni identidad
 * libre, así que un controlador no puede inyectarlos aunque alguien lo intente
 * desde el cuerpo de la petición. `ejecutarReposicionAutomatica` mantiene sus
 * opciones completas para las pruebas y para el uso interno.
 */
export async function correrReposicion(
  actor: ActorAutenticado,
  modo: ModoEjecucion,
): Promise<ResumenReposicion> {
  return ejecutarReposicionAutomatica({
    modoSimulacion: modo === "SIMULACION",
    limites: LIMITES_OPERATIVOS,
    actor: actor.email,
    auditor: { actorId: actor.id ?? undefined, actorEmail: actor.email },
  });
}

export async function ejecutarReposicionAutomatica(
  opts: OpcionesReposicion = {},
): Promise<ResumenReposicion> {
  const topes = opts.limites ?? LIMITES;
  const actor = opts.actor ?? "sistema";
  const simular = opts.modoSimulacion === true;
  const modo: ModoEjecucion = simular ? "SIMULACION" : "REAL";
  const limite = Math.min(
    topes.maxOrdenesPorCorrida,
    Math.max(1, opts.limite ?? topes.maxOrdenesPorCorrida),
  );

  const auditor: Actor = opts.auditor ?? { actorEmail: ACTOR_SISTEMA };
  const auditoriaId = await iniciarEjecucion(modo, auditor);

  const resumen: ResumenReposicion = {
    modo,
    auditoriaId,
    candidatas: 0,
    ordenesCreadas: 0,
    omitidas: 0,
    unidadesPedidas: 0,
    valorTotalMovido: 0,
    advertencias: [],
    detalle: [],
  };

  const anotarSiProcede = async (rec: Reponible, motivo: string) => {
    if (!simular) await anotar(rec, motivo);
    resumen.omitidas++;
    resumen.detalle.push({ recomendacionId: rec.id, ok: false, motivo });
  };

  try {
    const candidatas = await prisma.recomendacion.findMany({
      where: { tipo: "REPOSICION", estado: "NUEVA" },
      orderBy: [{ puntuacion: "desc" }, { id: "asc" }],
      take: limite,
      select: {
        id: true, productoId: true, sucursalDestinoId: true,
        cantidadSugerida: true, evidencia: true,
      },
    });
    resumen.candidatas = candidatas.length;

    for (const rec of candidatas) {
      const invalida = validarReposicion(rec);
      if (invalida) {
        await anotarSiProcede(rec, invalida);
        resumen.advertencias.push({
          tipo: "VALIDACION", mensaje: invalida, recomendacionId: rec.id,
        });
        continue;
      }

      const sede = await prisma.sucursal.findUnique({
        where: { id: rec.sucursalDestinoId! },
        select: { id: true },
      });
      if (!sede) {
        const motivo = "la sede de destino ya no existe";
        await anotarSiProcede(rec, motivo);
        resumen.advertencias.push({
          tipo: "VALIDACION", mensaje: motivo, recomendacionId: rec.id,
        });
        continue;
      }

      const proveedor = await proveedorDelProducto(rec.productoId!);
      if (!proveedor) {
        const motivo =
          "no hay ningún proveedor con historial de compras de este producto";
        await anotarSiProcede(rec, motivo);
        resumen.advertencias.push({
          tipo: "SIN_PROVEEDOR", mensaje: motivo, recomendacionId: rec.id,
        });
        continue;
      }

      // El tope de la corrida se comprueba con lo ya comprometido acumulado, y
      // en cuanto la siguiente orden no cabe, la corrida se detiene. Lo que
      // queda por revisar tiene que quedar intacto para que alguien lo mire.
      const valor =
        Math.round(rec.cantidadSugerida! * proveedor.costoUnitario * 100) / 100;
      if (resumen.valorTotalMovido + valor > topes.maxValorTotalMovido) {
        const motivo =
          `se alcanzó el tope de ${topes.maxValorTotalMovido.toLocaleString("es-CO")} ` +
          `pesos por corrida; el resto queda para la siguiente`;
        resumen.advertencias.push({
          tipo: "TOPE_DE_CORRIDA", mensaje: motivo, recomendacionId: rec.id,
        });
        break;
      }

      try {
        const hecho = await emitirOrden(rec, proveedor, actor, simular);
        resumen.ordenesCreadas++;
        resumen.unidadesPedidas += hecho.cantidad;
        resumen.valorTotalMovido =
          Math.round((resumen.valorTotalMovido + hecho.valor) * 100) / 100;
        resumen.detalle.push({
          recomendacionId: rec.id, ok: true,
          ordenCompraId: hecho.ordenCompraId, cantidad: hecho.cantidad,
          valor: hecho.valor,
          productoId: rec.productoId ?? undefined,
          proveedorId: proveedor.proveedorId,
          sucursalDestinoId: rec.sucursalDestinoId ?? undefined,
        });
      } catch (e) {
        const motivo = e instanceof AppError ? e.message : "no se pudo emitir la orden";
        await anotarSiProcede(rec, motivo);
        resumen.advertencias.push({
          tipo: "VALIDACION", mensaje: motivo, recomendacionId: rec.id,
        });
      }
    }

    if (simular) resumen.ordenesSimuladas = resumen.detalle.filter((d) => d.ok);

    // Nada aquí queda FALLIDO: crear una orden no compite con nadie por una
    // fila, así que lo único que puede pasar es que falten datos. Las omisiones
    // no son fallos del sistema, son premisas que no se cumplen.
    await finalizarEjecucion(auditoriaId, {
      estado: estadoSegunResultado(resumen.ordenesCreadas, 0),
      ordenesCreadas: resumen.ordenesCreadas,
      ordenesFallidas: 0,
      valorTotalMovido: resumen.valorTotalMovido,
    });
    return resumen;
  } catch (e) {
    await finalizarEjecucion(auditoriaId, {
      estado: "FALLIDO",
      ordenesCreadas: resumen.ordenesCreadas,
      ordenesFallidas: resumen.omitidas,
      valorTotalMovido: resumen.valorTotalMovido,
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
}

/** Anota por qué se saltó una recomendación, sin cambiarle el estado. */
async function anotar(
  rec: { id: number; evidencia: Prisma.JsonValue },
  motivo: string,
): Promise<void> {
  const base =
    rec.evidencia !== null && typeof rec.evidencia === "object" && !Array.isArray(rec.evidencia)
      ? { ...(rec.evidencia as Record<string, unknown>) }
      : {};
  base.ejecucion = {
    fecha: new Date().toISOString().slice(0, 10),
    omitida: motivo,
  };
  await prisma.recomendacion.update({
    where: { id: rec.id },
    data: { evidencia: base as Prisma.InputJsonValue },
  });
}
