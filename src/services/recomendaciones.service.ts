import {
  Prisma,
  TipoRecomendacion,
  EstadoRecomendacion,
  ConfianzaRecomendacion,
  type Alerta,
  type EstadoAlerta,
} from "@prisma/client";
import { prisma } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";
import { AppError } from "../utils/errors";
import {
  UMBRALES,
  type UmbralesAlertas,
  PESO_SEVERIDAD,
  type Severidad,
  confianzaPorMuestra,
  pesos,
  dosDecimales,
} from "./lib/alertas.config";

/**
 * Tablero de recomendaciones: qué hacer hoy, por sede, en orden.
 *
 * Toma las alertas abiertas y las convierte en acciones concretas. Sigue sin
 * ejecutar nada: escribe en `Recomendacion` y en ningún otro sitio. Que una
 * recomendación de traslado exista no mueve ni una unidad — eso es el Bloque 1C,
 * que leerá `sucursalOrigenId`, `sucursalDestinoId` y `cantidadSugerida`.
 *
 * ── Las cuatro preguntas ─────────────────────────────────────────────────────
 *
 * Toda recomendación responde por qué (`causaRaiz`), qué hacer (`accion`), qué
 * pasa si no se hace (`siNoSeActua`) y qué más se podría hacer (`alternativas`).
 * Son columnas separadas y obligatorias, no un párrafo: quien decide necesita
 * poder leer solo el riesgo, o solo las alternativas, sin releerlo todo.
 */

// ── Puntuación ───────────────────────────────────────────────────────────────

/**
 * Puntuación con la que se ordena el tablero.
 *
 *   puntuacion = impacto × pesoSeveridad × factorUrgencia × factorAmplitud
 *
 * El impacto manda, porque es lo único comparable entre problemas distintos.
 * Los otros tres son correctores: una alerta crítica pesa más que una media con
 * el mismo dinero en juego; una urgente adelanta a una que puede esperar; y una
 * que afecta a muchas unidades adelanta a una puntual.
 *
 * Se devuelve el número además del puesto para que el tablero pueda explicar
 * por qué una cosa va antes que otra.
 */
export function puntuar(
  impacto: number,
  severidad: Severidad,
  diasParaActuar: number,
  unidades: number,
): number {
  const peso = PESO_SEVERIDAD[severidad] ?? 1;
  // De 1,5 (hay que actuar hoy) a 1,0 (hay margen de un mes).
  const urgencia = 1 + 0.5 * Math.max(0, 1 - Math.min(diasParaActuar, 30) / 30);
  // Logarítmico: 1.000 unidades importan más que 10, pero no cien veces más.
  const amplitud = 1 + Math.log10(1 + Math.max(0, unidades)) / 10;
  return dosDecimales(Math.max(0, impacto) * peso * urgencia * amplitud);
}

/**
 * Lo que de verdad se recupera al aplicar una recomendación.
 *
 * No es lo mismo que el impacto de la alerta. La alerta dice cuánto cuesta el
 * problema entero; la recomendación solo puede prometer la parte que su acción
 * resuelve. Si faltan 40 unidades y el único origen posible puede ceder 12, lo
 * que se recupera es el 30 %, no el 100 %.
 *
 * Sin esta distinción el tablero exageraría: sumaría el problema completo
 * detrás de una acción que lo resuelve a medias, y una acción parcial cara
 * adelantaría a una completa barata.
 */
export function calcularImpactoEconomico(
  impactoDelProblema: number,
  unidadesQueCubre: number,
  unidadesNecesarias: number,
): number {
  if (unidadesNecesarias <= 0) return dosDecimales(Math.max(0, impactoDelProblema));
  const cobertura = Math.min(1, Math.max(0, unidadesQueCubre) / unidadesNecesarias);
  return dosDecimales(Math.max(0, impactoDelProblema) * cobertura);
}

// ── Balanceo: buscar de dónde traer la mercancía ──────────────────────────

interface OrigenPosible {
  sucursalId: number;
  sucursal: string;
  disponible: number;
  demandaDiaria: number;
  excedente: number;
}

/**
 * Sedes que podrían ceder unidades de un producto.
 *
 * Una sede es origen válido si, tras ceder, le sigue quedando cobertura para
 * `diasCoberturaMinima`. Sin esa condición Balanceo resolvería un quiebre
 * creando otro, que es la forma más común de que un sistema de traslados pierda
 * la confianza de quien lo usa.
 */
async function origenesPosibles(
  productoId: number,
  excluirSucursalId: number,
  cfg: UmbralesAlertas,
): Promise<OrigenPosible[]> {
  const org = orgParaSql("origenesPosibles");
  return prisma.$queryRaw<OrigenPosible[]>`
    WITH demanda AS (
      SELECT v."sucursalId", SUM(v.cantidad)::numeric / ${cfg.ventanaDemandaDias} AS diaria
      FROM "Venta" v
      WHERE v."productoId" = ${productoId}
        AND v."createdAt" >= NOW() - (${cfg.ventanaDemandaDias} || ' days')::interval
        AND v."organizationId" = ${org}
      GROUP BY 1
    )
    SELECT i."sucursalId",
           s.nombre                                            AS sucursal,
           (i.cantidad - i.reservada - i.cuarentena)           AS disponible,
           COALESCE(d.diaria, 0)::float8                       AS "demandaDiaria",
           FLOOR(
             (i.cantidad - i.reservada - i.cuarentena)
             - COALESCE(d.diaria, 0) * ${cfg.diasCoberturaMinima}
           )::int                                              AS excedente
    FROM "Inventario" i
    JOIN "Sucursal" s ON s.id = i."sucursalId" AND s."organizationId" = ${org}
    LEFT JOIN demanda d ON d."sucursalId" = i."sucursalId"
    WHERE i."productoId" = ${productoId}
      AND i."sucursalId" <> ${excluirSucursalId}
      AND i."organizationId" = ${org}
      AND (i.cantidad - i.reservada - i.cuarentena)
          - COALESCE(d.diaria, 0) * ${cfg.diasCoberturaMinima} >= ${cfg.minimoTraslado}
    ORDER BY excedente DESC
    LIMIT 3
  `;
}

// ── Traducción de alerta a recomendación ─────────────────────────────────────

interface Borrador {
  clave: string;
  tipo: TipoRecomendacion;
  puntuacion: number;
  productoId: number | null;
  sucursalOrigenId: number | null;
  sucursalDestinoId: number | null;
  clienteId: number | null;
  cantidadSugerida: number | null;
  causaRaiz: string;
  accion: string;
  siNoSeActua: string;
  alternativas: string;
  impactoEstimado: number;
  /**
   * Cuanto dinero MUEVE la accion: cantidad x costo de la mercancia.
   *
   * No es `impactoEstimado`, que es lo que se GANA. Un traslado puede recuperar
   * poco margen y aun asi mover una fortuna --producto caro, margen estrecho--,
   * y ese es precisamente el que no debe ejecutarse solo. Con una sola cifra ese
   * caso pasaria desapercibido.
   */
  valorEstimado: number;
  confianza: ConfianzaRecomendacion;
  evidencia: Prisma.InputJsonValue;
  alertaId: number;
}

/** Lee un número de la evidencia sin confiar en su forma. */
const num = (ev: unknown, campo: string): number => {
  const v = (ev as Record<string, unknown> | null)?.[campo];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
};

/** Lee un texto de la evidencia sin confiar en su forma. */
const texto = (ev: unknown, campo: string): string => {
  const v = (ev as Record<string, unknown> | null)?.[campo];
  return typeof v === "string" ? v : "";
};

/**
 * Convierte una alerta en la acción concreta que le corresponde.
 *
 * Las de falta de stock son las únicas que necesitan consultar la base otra vez:
 * hay que buscar de dónde traer la mercancía. El resto se resuelven con lo que
 * la alerta ya trae.
 */
async function borradorDesdeAlerta(
  a: Alerta,
  cfg: UmbralesAlertas,
): Promise<Borrador | null> {
  const sev = a.severidad as Severidad;
  const ev = a.evidencia;

  // El valor de la mercancia en juego. Solo tiene sentido cuando hay producto y
  // unidades: una revision de precio o la reactivacion de un cliente no mueven
  // nada, y ahi el valor es cero.
  const costo =
    a.productoId === null
      ? 0
      : (
          await prisma.producto.findUnique({
            where: { id: a.productoId },
            select: { costo: true },
          })
        )?.costo ?? 0;
  const valorDe = (unidades: number | null) =>
    unidades === null || unidades <= 0 ? 0 : dosDecimales(unidades * costo);

  const comun = {
    alertaId: a.id,
    productoId: a.productoId,
    clienteId: a.clienteId,
    impactoEstimado: a.impactoEstimado,
    valorEstimado: 0,
    causaRaiz: a.causaRaiz,
  };

  switch (a.tipo) {
    // ── Falta de stock → traslado si hay de dónde; si no, compra ────────────
    case "STOCK_AGOTADO":
    case "STOCK_CRITICO": {
      if (a.productoId === null || a.sucursalId === null) return null;
      const faltan = Math.max(1, a.unidadesAfectadas);
      const origenes = await origenesPosibles(a.productoId, a.sucursalId, cfg);
      const mejor = origenes[0];
      const diasParaActuar = num(ev, "diasCobertura") || 0;
      const ventasMuestra = num(ev, "unidadesVendidas");

      if (mejor && mejor.excedente >= cfg.minimoTraslado) {
        const cantidad = Math.max(
          cfg.minimoTraslado,
          Math.min(faltan, mejor.excedente),
        );
        const alternativa =
          origenes[1]
            ? `Traer las unidades desde ${origenes[1].sucursal}, que tiene ${origenes[1].excedente} de excedente, ` +
              `o comprarlas al proveedor si ninguna sede quiere ceder.`
            : `Comprar las unidades al proveedor en vez de trasladarlas.`;
        // El traslado solo puede prometer lo que cabe en las unidades que se
        // mueven, no el quiebre entero.
        const recuperable = calcularImpactoEconomico(a.impactoEstimado, cantidad, faltan);
        return {
          ...comun,
          impactoEstimado: recuperable,
          clave: `TRASLADO:${a.productoId}:${mejor.sucursalId}:${a.sucursalId}`,
          tipo: "TRASLADO",
          sucursalOrigenId: mejor.sucursalId,
          sucursalDestinoId: a.sucursalId,
          cantidadSugerida: cantidad,
          valorEstimado: valorDe(cantidad),
          accion: `Trasladar ${cantidad} unidades desde ${mejor.sucursal} a la sede afectada.`,
          siNoSeActua:
            `Se mantiene el quiebre y se pierden alrededor de ${pesos(a.impactoEstimado)} de margen, ` +
            `mientras ${mejor.sucursal} conserva unidades que allí no rotan.`,
          alternativas: alternativa,
          confianza: confianzaPorMuestra(ventasMuestra),
          puntuacion: puntuar(recuperable, sev, diasParaActuar, faltan),
          evidencia: {
            origen: { sucursalId: mejor.sucursalId, excedente: mejor.excedente,
                      disponible: mejor.disponible, demandaDiaria: +mejor.demandaDiaria.toFixed(3) },
            faltanEnDestino: faltan,
            cantidadSugerida: cantidad,
            impactoDelProblema: a.impactoEstimado,
            recuperableConEsteTraslado: recuperable,
            otrosOrigenes: origenes.slice(1).map((o) => ({
              sucursalId: o.sucursalId, excedente: o.excedente,
            })),
            formula: "min(faltanEnDestino, excedenteOrigen), respetando la cobertura del origen",
          },
        };
      }

      // Nadie puede ceder sin quedarse corto: hay que comprar.
      return {
        ...comun,
        clave: `REPOSICION:${a.productoId}:${a.sucursalId}`,
        tipo: "REPOSICION",
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: faltan,
        valorEstimado: valorDe(faltan),
        accion: `Emitir una orden de compra por ${faltan} unidades para la sede afectada.`,
        siNoSeActua:
          `El quiebre continúa y se pierden alrededor de ${pesos(a.impactoEstimado)} de margen ` +
          `en los próximos ${cfg.diasReposicion} días.`,
        alternativas:
          `Ninguna otra sede puede ceder unidades sin quedarse por debajo de ` +
          `${cfg.diasCoberturaMinima} días de cobertura. Otra opción es ofrecer un producto sustituto.`,
        confianza: confianzaPorMuestra(ventasMuestra),
        puntuacion: puntuar(a.impactoEstimado, sev, diasParaActuar, faltan),
        evidencia: {
          faltanEnDestino: faltan,
          origenesDescartados: origenes.length,
          motivo: "ninguna sede tiene excedente suficiente sin comprometer su propia cobertura",
        },
      };
    }

    // ── Sobrestock → liquidar o mover ───────────────────────────────────────
    case "STOCK_EXCESIVO": {
      if (a.sucursalId === null) return null;
      const exceso = Math.max(1, a.unidadesAfectadas);
      return {
        ...comun,
        clave: `LIQUIDAR_STOCK:${a.productoId}:${a.sucursalId}`,
        tipo: "LIQUIDAR_STOCK",
        // Sin origen: aquí no se mueve nada entre sedes. La sede que tiene el
        // exceso es la que debe actuar, y en el tablero manda `destino`, así
        // que va ahí. Poner la misma sede en los dos campos describiría un
        // traslado de una sede a sí misma, que además la base rechaza por
        // `Recomendacion_origen_distinto_destino`. Si el excedente acabara
        // moviéndose a otra sede, eso ya sería un TRASLADO.
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: exceso,
        valorEstimado: valorDe(exceso),
        accion: `Liquidar o redistribuir ${exceso} unidades sobrantes de esta sede.`,
        siNoSeActua:
          `${pesos(a.impactoEstimado)} siguen inmovilizados en mercancía que a este ritmo ` +
          `tardará más de ${cfg.diasCoberturaExcesiva} días en venderse.`,
        alternativas:
          `Trasladar el excedente a una sede con demanda, promocionarlo, o devolverlo al ` +
          `proveedor si el acuerdo lo permite.`,
        confianza: confianzaPorMuestra(num(ev, "diasCobertura") > 0 ? 30 : 0),
        puntuacion: puntuar(a.impactoEstimado, sev, 30, exceso),
        evidencia: { exceso, diasCobertura: num(ev, "diasCobertura"),
                     capitalInmovilizado: a.impactoEstimado },
      };
    }

    // ── Margen bajo → revisar precio o costo ────────────────────────────────
    case "MARGEN_BAJO": {
      if (a.productoId === null) return null;
      return {
        ...comun,
        clave: `REVISION_PRECIO:${a.productoId}`,
        tipo: "REVISION_PRECIO",
        sucursalOrigenId: null,
        sucursalDestinoId: null,
        cantidadSugerida: null,
        accion: `Revisar precio y costo de este producto para recuperar margen.`,
        siNoSeActua:
          `Se siguen dejando de ganar unos ${pesos(a.impactoEstimado)} cada ` +
          `${cfg.ventanaDemandaDias} días con el mismo volumen de ventas.`,
        alternativas:
          `Renegociar el costo con el proveedor, subir el precio, venderlo en paquete con ` +
          `productos de más margen, o retirarlo del surtido.`,
        confianza: confianzaPorMuestra(num(ev, "ventas")),
        puntuacion: puntuar(a.impactoEstimado, sev, 30, a.unidadesAfectadas),
        evidencia: { margenPct: num(ev, "margenPct"), ingresos: num(ev, "ingresos"),
                     margenObjetivoPct: num(ev, "margenObjetivoPct") },
      };
    }

    // ── Ventas en caída → no hay acción mecánica, hay que mirar ─────────────
    case "VENTAS_EN_CAIDA": {
      if (a.sucursalId === null) return null;
      return {
        ...comun,
        clave: `REVISION_VENTAS:${a.sucursalId}`,
        tipo: "REVISION_PRECIO",
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: null,
        accion: `Revisar la operación de esta sede: disponibilidad, precios y actividad comercial.`,
        siNoSeActua:
          `Si la tendencia se mantiene otro periodo igual, se dejarán de ganar alrededor de ` +
          `${pesos(a.impactoEstimado)}.`,
        alternativas:
          `Comparar con sedes de tamaño parecido, revisar si hay quiebres que expliquen la ` +
          `caída, o comprobar si es estacional antes de intervenir.`,
        confianza: "MEDIA",
        puntuacion: puntuar(a.impactoEstimado, sev, 15, 0),
        evidencia: { caidaPct: num(ev, "caidaPct"), montoActual: num(ev, "montoActual"),
                     montoPrevio: num(ev, "montoPrevio") },
      };
    }

    // ── Cliente inactivo ────────────────────────────────────────────────────
    case "CLIENTE_INACTIVO": {
      if (a.clienteId === null) return null;
      // La alerta declara con qué métrica calculó su impacto, y hay que
      // respetarla: cuando las compras del cliente no traen costo histórico,
      // `margenPorDia` no existe —a propósito— y `num()` devolvería 0, así que
      // el texto prometía "unos $0 de margen al mes". Con la base declarada se
      // nombra lo que de verdad se midió.
      const porMargen = texto(ev, "baseImpacto") !== "INGRESOS";
      const porDia = porMargen ? num(ev, "margenPorDia") : num(ev, "ingresoPorDia");
      return {
        ...comun,
        clave: `REACTIVAR_CLIENTE:${a.clienteId}`,
        tipo: "REACTIVAR_CLIENTE",
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: null,
        accion: `Contactar al cliente desde su sede habitual para entender por qué dejó de comprar.`,
        siNoSeActua: porMargen
          ? `Se consolida la pérdida de un cliente que aportaba unos ` +
            `${pesos(porDia * 30)} de margen al mes.`
          : `Se consolida la pérdida de un cliente que facturaba unos ` +
            `${pesos(porDia * 30)} al mes. Sin costos históricos no se puede ` +
            `calcular cuánto de eso era margen.`,
        alternativas:
          `Ofrecerle condiciones especiales, asignarle un comercial, o darlo por perdido y ` +
          `reasignar el esfuerzo a captación.`,
        confianza: confianzaPorMuestra(num(ev, "comprasHistoricas")),
        puntuacion: puntuar(a.impactoEstimado, sev, num(ev, "diasSinComprar") > 120 ? 30 : 10, 0),
        evidencia: { diasSinComprar: num(ev, "diasSinComprar"),
                     comprasHistoricas: num(ev, "comprasHistoricas"),
                     baseImpacto: porMargen ? "MARGEN" : "INGRESOS",
                     coberturaCostoPct: num(ev, "coberturaCostoPct"),
                     ...(porMargen
                       ? { margenPorDia: porDia }
                       : { ingresoPorDia: porDia }) },
      };
    }

    // ── Reserva estancada ───────────────────────────────────────────────────
    case "RESERVA_ESTANCADA": {
      if (a.sucursalId === null) return null;
      return {
        ...comun,
        clave: `LIBERAR_RESERVA:${a.productoId}:${a.sucursalId}`,
        tipo: "LIBERAR_RESERVA",
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: a.unidadesAfectadas,
        valorEstimado: valorDe(a.unidadesAfectadas),
        accion: `Confirmar o liberar ${a.unidadesAfectadas} unidades reservadas en esta sede.`,
        siNoSeActua:
          `${pesos(a.impactoEstimado)} siguen comprometidos en unidades que no se pueden ` +
          `vender y que quizá ya nadie espera.`,
        alternativas:
          `Contactar a quien hizo la reserva antes de liberarla, o fijarle una fecha límite.`,
        confianza: "ALTA",
        puntuacion: puntuar(a.impactoEstimado, sev, 7, a.unidadesAfectadas),
        evidencia: { unidades: a.unidadesAfectadas, diasQuieto: num(ev, "diasQuieto") },
      };
    }

    // ── Cuarentena prolongada ───────────────────────────────────────────────
    case "CUARENTENA_PROLONGADA": {
      if (a.sucursalId === null) return null;
      return {
        ...comun,
        clave: `RESOLVER_CUARENTENA:${a.productoId}:${a.sucursalId}`,
        tipo: "RESOLVER_CUARENTENA",
        sucursalOrigenId: null,
        sucursalDestinoId: a.sucursalId,
        cantidadSugerida: a.unidadesAfectadas,
        valorEstimado: valorDe(a.unidadesAfectadas),
        accion: `Resolver la cuarentena de ${a.unidadesAfectadas} unidades: liberar, devolver o dar de baja.`,
        siNoSeActua:
          `${pesos(a.impactoEstimado)} en riesgo de convertirse en merma definitiva. ` +
          `Cuanto más tiempo pasa, menos opciones quedan.`,
        alternativas:
          `Revisar si la mercancía es recuperable, negociar la devolución con el proveedor, ` +
          `o venderla con descuento si el defecto es cosmético.`,
        confianza: "ALTA",
        puntuacion: puntuar(a.impactoEstimado, sev, 3, a.unidadesAfectadas),
        evidencia: { unidades: a.unidadesAfectadas, diasQuieto: num(ev, "diasQuieto") },
      };
    }

    default:
      return null;
  }
}

// ── Generación del tablero ───────────────────────────────────────────────────

export interface ResumenGeneracion {
  alertasConsideradas: number;
  generadas: number;
  nuevas: number;
  actualizadas: number;
  /** Acciones que se retiraron del tablero porque su alerta se cerró. */
  cerradas: number;
  /** Acciones que volvieron al tablero porque su alerta se reabrió. */
  reabiertas: number;
  porTipo: Record<string, number>;
}

/** Estados de alerta en los que la acción sigue teniendo sentido. */
const ALERTA_ABIERTA: EstadoAlerta[] = ["NUEVA", "EN_PROCESO"];

/** Fecha corta para los marcadores de las transiciones. */
const hoy = () => new Date().toISOString().slice(0, 10);

/** Deja la evidencia como objeto para poder anotarle la transición. */
const comoObjeto = (ev: unknown): Record<string, unknown> =>
  ev !== null && typeof ev === "object" && !Array.isArray(ev)
    ? { ...(ev as Record<string, unknown>) }
    : {};

/**
 * Retira del tablero las acciones cuyo problema ya no existe.
 *
 * ── Por qué hace falta ──────────────────────────────────────────────────────
 *
 * `generarRecomendaciones` solo mira alertas ABIERTAS, así que una acción cuya
 * alerta se cerró no vuelve a pasar por el upsert: se quedaría en NUEVA para
 * siempre. En el ensayo se comprobó: al cerrarse una alerta de stock crítico,
 * su TRASLADO seguía visible con sede origen, sede destino y cantidad. El
 * Bloque 1C leería esos tres campos y movería mercancía para resolver un
 * quiebre que ya no existe.
 *
 * ── Por qué DESCARTADA y no un estado propio ────────────────────────────────
 *
 * Porque `EstadoRecomendacion` solo tiene NUEVA, EN_PROCESO, APLICADA y
 * DESCARTADA, y este bloque no autoriza tocar el esquema. De los cuatro,
 * DESCARTADA es el único que no miente: APLICADA afirmaría que alguien ejecutó
 * la acción, y nadie la ejecutó.
 *
 * Lo que DESCARTADA no puede distinguir —si la retiró una persona o si se
 * quedó sin objeto— se guarda en `evidencia.cierreAutomatico`. Eso mantiene la
 * diferencia consultable y hace el cambio reversible: si algún día se añade
 * NO_APLICA al enum, el backfill sale de ese marcador.
 *
 * ── Qué NO se toca ──────────────────────────────────────────────────────────
 *
 * EN_PROCESO, por la misma razón que en las alertas: quien la está atendiendo
 * puede estar a mitad del traslado que hizo desaparecer el problema, y
 * retirársela del tablero le borraría el trabajo que acaba de hacer.
 *
 * APLICADA y DESCARTADA tampoco: ya estaban cerradas, y volver a escribirlas
 * cambiaría su marca de tiempo sin que haya pasado nada.
 */
async function cerrarHuerfanas(): Promise<number> {
  const huerfanas = await prisma.recomendacion.findMany({
    where: {
      estado: "NUEVA",
      OR: [
        // La alerta se borró: la acción se quedó sin origen que la justifique.
        { alertaId: null },
        { alerta: { estado: { notIn: ALERTA_ABIERTA } } },
      ],
    },
    select: {
      id: true,
      evidencia: true,
      alertaId: true,
      alerta: { select: { estado: true } },
    },
  });
  if (huerfanas.length === 0) return 0;

  const TANDA = 25;
  for (let i = 0; i < huerfanas.length; i += TANDA) {
    await Promise.all(
      huerfanas.slice(i, i + TANDA).map((r) => {
        const evidencia = comoObjeto(r.evidencia);
        evidencia.cierreAutomatico = {
          fecha: hoy(),
          motivo: r.alertaId === null
            ? "la alerta que la originó ya no existe"
            : "la alerta que la originó dejó de estar abierta",
          alertaId: r.alertaId,
          estadoAlerta: r.alerta?.estado ?? null,
        };
        // Se borra la marca de reapertura anterior si la hubiera: describe la
        // transición vigente, no el historial entero.
        delete evidencia.reaperturaAutomatica;
        return prisma.recomendacion.update({
          where: { id: r.id },
          data: { estado: "DESCARTADA", evidencia: evidencia as Prisma.InputJsonValue },
        });
      }),
    );
  }
  return huerfanas.length;
}

/**
 * Genera el tablero a partir de las alertas abiertas y lo persiste.
 *
 * El reparto y el recorte los hace `priorizarRecomendaciones`; aquí solo se
 * traduce cada alerta a una acción y se guarda el resultado.
 */
/**
 * Se queda con lo que de verdad cabe en el tablero de hoy.
 *
 * El recorte es POR SEDE, no global, y esa es la decisión que importa. Con un
 * ranking único las sedes grandes coparían la lista entera: el supervisor de
 * Buenaventura nunca vería su propio quiebre, por urgente que fuera para él,
 * porque siempre habría diez problemas más caros en Bogotá.
 *
 * Las recomendaciones sin sede —una revisión de precio, que es transversal—
 * forman su propio grupo y conservan las mejores igual que las demás.
 */
export function priorizarRecomendaciones<T extends { sucursalDestinoId: number | null; puntuacion: number }>(
  borradores: T[],
  cfg: UmbralesAlertas = UMBRALES,
): T[] {
  const porSede = new Map<number | null, T[]>();
  for (const b of borradores) {
    const lista = porSede.get(b.sucursalDestinoId);
    if (lista) lista.push(b);
    else porSede.set(b.sucursalDestinoId, [b]);
  }

  const salida: T[] = [];
  for (const lista of porSede.values()) {
    lista.sort((x, y) => y.puntuacion - x.puntuacion);
    salida.push(...lista.slice(0, cfg.topPorSede));
  }
  // Orden global por puntuación: la numeración por sede se hace después, pero
  // el tablero de dirección quiere ver primero lo más grave del país.
  return salida.sort((x, y) => y.puntuacion - x.puntuacion);
}

export async function generarRecomendaciones(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<ResumenGeneracion> {
  const alertas = await prisma.alerta.findMany({
    where: { estado: { in: ["NUEVA", "EN_PROCESO"] } },
    orderBy: { impactoEstimado: "desc" },
  });

  const borradores: Borrador[] = [];
  for (const a of alertas) {
    const b = await borradorDesdeAlerta(a, cfg);
    if (b) borradores.push(b);
  }

  const seleccionadas = priorizarRecomendaciones(borradores, cfg);
  const contadorPorSede = new Map<number | null, number>();

  const resumen: ResumenGeneracion = {
    alertasConsideradas: alertas.length,
    generadas: seleccionadas.length,
    nuevas: 0,
    actualizadas: 0,
    cerradas: 0,
    reabiertas: 0,
    porTipo: {},
  };

  // La prioridad se asigna antes de tocar la base, para poder escribir por
  // lotes en vez de fila a fila.
  const conPrioridad = seleccionadas.map((b) => {
    const n = (contadorPorSede.get(b.sucursalDestinoId) ?? 0) + 1;
    contadorPorSede.set(b.sucursalDestinoId, n);
    resumen.porTipo[b.tipo] = (resumen.porTipo[b.tipo] ?? 0) + 1;
    return { ...b, prioridad: n };
  });
  // Ojo con el orden: el cierre tiene que correr AUNQUE no haya nada que
  // generar. El caso en que más importa es justo ese —se cerraron todas las
  // alertas—, y un `return` temprano antes del cierre dejaría el tablero
  // entero congelado con acciones muertas.
  if (conPrioridad.length === 0) {
    resumen.cerradas = await cerrarHuerfanas();
    return resumen;
  }

  const previas = await prisma.recomendacion.findMany({
    where: { clave: { in: conPrioridad.map((b) => b.clave) } },
    select: { id: true, clave: true, estado: true, evidencia: true },
  });
  const porClave = new Map(previas.map((x) => [x.clave, x]));

  const nuevas = conPrioridad.filter((b) => !porClave.has(b.clave));
  if (nuevas.length) {
    await prisma.recomendacion.createMany({ data: nuevas });
    resumen.nuevas = nuevas.length;
  }

  const TANDA = 25;
  const existentes = conPrioridad.filter((b) => porClave.has(b.clave));
  for (let i = 0; i < existentes.length; i += TANDA) {
    await Promise.all(
      existentes.slice(i, i + TANDA).map(({ clave, ...datos }) => {
        const previa = porClave.get(clave)!;
        // Igual que con las alertas: se refrescan las cifras, no el estado. Si
        // alguien la marcó EN_PROCESO, esa decisión se respeta. Lo cerrado sí
        // vuelve a NUEVA: si el borrador se ha vuelto a generar es que su
        // alerta está abierta otra vez, y que alguien la diera por hecha no
        // significa que el inventario se haya movido.
        // FALLIDA también vuelve: un conflicto de concurrencia es transitorio,
        // y si el borrador se ha regenerado ese momento ya pasó. Dejarla
        // fallida para siempre inutilizaría la acción por un choque de
        // milisegundos.
        const cerrada = previa.estado !== "NUEVA" && previa.estado !== "EN_PROCESO";
        if (cerrada) resumen.reabiertas++;
        else resumen.actualizadas++;

        const evidencia = comoObjeto(datos.evidencia);
        if (cerrada) {
          // Se conserva el motivo del cierre anterior: sin él no se sabría si
          // volvió de un descarte manual o de un cierre del sistema.
          const antes = comoObjeto(previa.evidencia);
          if (antes.cierreAutomatico) evidencia.cierreAutomatico = antes.cierreAutomatico;
          evidencia.reaperturaAutomatica = {
            fecha: hoy(),
            estadoAnterior: previa.estado,
          };
        }

        return prisma.recomendacion.update({
          where: { id: previa.id },
          data: {
            ...datos,
            evidencia: evidencia as Prisma.InputJsonValue,
            ...(cerrada ? { estado: "NUEVA" as const, aplicadaEn: null } : {}),
          },
        });
      }),
    );
  }

  resumen.cerradas = await cerrarHuerfanas();
  return resumen;
}

// ── Consulta ─────────────────────────────────────────────────────────────────

/** El tablero de una sede: lo que hay que hacer hoy, en orden. */
export interface FiltroRecomendaciones {
  sucursalId?: number;
  tipo?: TipoRecomendacion;
  estado?: EstadoRecomendacion;
  soloAbiertas?: boolean;
  limite?: number;
}

/**
 * Listado plano de recomendaciones, para consulta.
 *
 * Distinto de `tableroDeSede`: aquel arma la vista de una sede con su titular y
 * su resumen; esto solo devuelve filas filtradas, que es lo que necesita quien
 * pregunta "¿qué traslados hay propuestos?" sin querer el tablero entero.
 *
 * Ordena por puntuación, que es el orden en que hay que mirarlas.
 */
/**
 * El `where` que comparten la página y su conteo.
 *
 * ── Por qué se extrae en vez de escribirlo dos veces ────────────────────────
 *
 * Porque un conteo que no filtre exactamente igual que las filas es peor que no
 * tener conteo: da un número que nadie puede comprobar y que parece
 * autoritativo. Con dos copias, la primera vez que alguien añada un filtro a una
 * y no a la otra, el total empieza a mentir en silencio. Una sola definición
 * hace que esa divergencia no sea posible.
 *
 * `soloAbiertas` pisa `estado` cuando vienen los dos, porque se expande después.
 * Es el comportamiento que ya había y se conserva TAL CUAL: esto arregla el
 * conteo, no la semántica de los filtros.
 *
 * El inquilino no está aquí, y no es un olvido: `Recomendacion` figura en
 * `MODELOS_CON_TENANT` y tanto `findMany` como `count` en `CON_WHERE`, así que la
 * extensión de Prisma añade `organizationId` —y lo PISA si alguien lo trajera— a
 * las dos consultas por igual.
 */
function whereRecomendaciones(
  filtro: FiltroRecomendaciones,
): Prisma.RecomendacionWhereInput {
  return {
    ...(filtro.sucursalId !== undefined
      ? { sucursalDestinoId: filtro.sucursalId }
      : {}),
    ...(filtro.tipo ? { tipo: filtro.tipo } : {}),
    ...(filtro.estado ? { estado: filtro.estado } : {}),
    ...(filtro.soloAbiertas ? { estado: { in: ["NUEVA", "EN_PROCESO"] } } : {}),
  };
}

/**
 * La página Y el total REAL del conjunto que la contiene.
 *
 * ── Por qué cambia la firma en vez de añadir una función aparte ─────────────
 *
 * En alertas se añadió `listarAlertasConTotal` y se conservó la original como
 * array, porque tres llamadas en pruebas la usaban así. Aquí no hay ninguna:
 * esta función tiene UN solo llamador en todo el repositorio, el controlador, y
 * ninguna prueba la invoca. Partirla en dos dejaría la original sin un solo
 * usuario — código muerto creado por simetría con un caso que no se parece.
 *
 * ── Por qué `Promise.all` y no `$transaction` ──────────────────────────────
 *
 * Es el patrón que ya usan `clientes.service.ts`, `inventory.service.ts` y
 * `alertas.service.ts` para exactamente esto, y no hay ni un `$transaction([…])`
 * en el repositorio. Una escritura entre las dos consultas puede desfasar el
 * conteo en una fila; para un contador informativo eso es aceptable, y envolverlo
 * introduciría un patrón nuevo para ganar una exactitud que nadie necesita.
 */
export async function listarRecomendaciones(filtro: FiltroRecomendaciones = {}) {
  const limite = Math.min(100, Math.max(1, filtro.limite ?? 20));
  const where = whereRecomendaciones(filtro);
  const [recomendaciones, totalCount] = await Promise.all([
    prisma.recomendacion.findMany({
      where,
      orderBy: [{ puntuacion: "desc" }, { id: "asc" }],
      take: limite,
    }),
    // MISMO `where`, SIN `take`. Es la única forma de saber cuántas hay: la
    // página no lo dice ni puede decirlo, porque está cortada justo donde el
    // dato se vuelve interesante.
    prisma.recomendacion.count({ where }),
  ]);
  return { recomendaciones, totalCount };
}

export async function tableroDeSede(sucursalId: number, cfg = UMBRALES) {
  if (!Number.isInteger(sucursalId) || sucursalId <= 0) {
    throw new AppError(400, "Id de sucursal inválido");
  }
  const sucursal = await prisma.sucursal.findUnique({ where: { id: sucursalId } });
  if (!sucursal) throw new AppError(404, `Sucursal ${sucursalId} no encontrada`);

  const recomendaciones = await prisma.recomendacion.findMany({
    where: {
      sucursalDestinoId: sucursalId,
      estado: { in: ["NUEVA", "EN_PROCESO"] },
    },
    orderBy: { prioridad: "asc" },
    take: cfg.topPorSede,
  });

  const impactoTotal = dosDecimales(
    recomendaciones.reduce((a, r) => a + r.impactoEstimado, 0),
  );
  const porTipo = recomendaciones.reduce<Record<string, number>>((acc, r) => {
    acc[r.tipo] = (acc[r.tipo] ?? 0) + 1;
    return acc;
  }, {});

  const alertasAbiertas = await prisma.alerta.count({
    where: { sucursalId, estado: { in: ["NUEVA", "EN_PROCESO"] } },
  });

  return {
    sucursal: { id: sucursal.id, codigo: sucursal.codigo, nombre: sucursal.nombre },
    resumen: {
      acciones: recomendaciones.length,
      alertasAbiertas,
      impactoTotal,
      porTipo,
      // Una frase, para que el resumen se lea sin interpretar cifras.
      titular:
        recomendaciones.length === 0
          ? "Sin acciones pendientes hoy."
          : `${recomendaciones.length} acciones pendientes por ${pesos(impactoTotal)} de impacto estimado.`,
    },
    recomendaciones,
  };
}

/** El tablero de todas las sedes, para la vista de dirección. */
export async function tableroGeneral(cfg = UMBRALES) {
  const sedes = await prisma.sucursal.findMany({ orderBy: { id: "asc" } });
  return Promise.all(sedes.map((s) => tableroDeSede(s.id, cfg)));
}

const TRANSICIONES: Record<EstadoRecomendacion, EstadoRecomendacion[]> = {
  NUEVA: ["EN_PROCESO", "APLICADA", "DESCARTADA"],
  EN_PROCESO: ["APLICADA", "DESCARTADA", "NUEVA"],
  APLICADA: ["NUEVA"],
  DESCARTADA: ["NUEVA"],
  // Desde un fallo se puede reintentar, tomar el relevo a mano o descartar.
  // A APLICADA no: no se aplicó nada.
  //
  // FALLIDA no aparece como DESTINO de ninguna transición, igual que NO_APLICA
  // en las alertas: solo la escribe el ejecutor. Es la constancia de que el
  // sistema intentó algo y no pudo, no una opinión que alguien pueda emitir.
  FALLIDA: ["NUEVA", "EN_PROCESO", "DESCARTADA"],
};

export async function actualizarEstadoRecomendacion(
  id: number,
  nuevo: EstadoRecomendacion,
) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, "Id de recomendación inválido");
  }
  const r = await prisma.recomendacion.findUnique({ where: { id } });
  if (!r) throw new AppError(404, `Recomendación ${id} no encontrada`);
  if (r.estado === nuevo) return r;
  if (!TRANSICIONES[r.estado].includes(nuevo)) {
    throw new AppError(409, `No se puede pasar de ${r.estado} a ${nuevo}.`);
  }
  return prisma.recomendacion.update({
    where: { id },
    data: {
      estado: nuevo,
      aplicadaEn: nuevo === "APLICADA" ? new Date() : null,
    },
  });
}
