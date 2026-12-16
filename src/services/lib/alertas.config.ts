/**
 * Umbrales y parámetros del centro de alertas.
 *
 * ── Por qué viven aquí y no repartidos por los detectores ────────────────────
 *
 * Ninguna de estas cifras es una verdad del negocio: son puntos de corte que
 * cada cliente acabará ajustando. Tenerlas juntas hace que se puedan revisar de
 * una ojeada, y que moverlas no exija tocar la lógica de detección.
 *
 * Cuando llegue la configuración por cliente (tabla `AlertaRegla`, Bloque 2),
 * este objeto pasa a ser el valor por defecto y lo de la base lo sobrescribe.
 * Por eso la forma es un objeto plano y no constantes sueltas.
 *
 * ── Sobre los límites por regla ──────────────────────────────────────────────
 *
 * Cada detector devuelve como mucho `limite` alertas, las de mayor impacto. No
 * es una simplificación: el ensayo tiene 23.740 celdas sin stock disponible, y
 * un centro de alertas con 23.740 filas no es un centro de alertas, es el mismo
 * problema en otro formato. Lo que se busca es la lista de lo que de verdad hay
 * que mirar hoy.
 */

export interface UmbralesAlertas {
  /** Días de historial que se consideran "demanda reciente". */
  ventanaDemandaDias: number;
  /** Días de venta que debe cubrir el stock para no ser crítico. */
  diasCoberturaMinima: number;
  /** Por encima de estos días de cobertura, el stock sobra. */
  diasCoberturaExcesiva: number;
  /** Días que se tarda en reponer; horizonte del lucro cesante. */
  diasReposicion: number;
  /** Ventanas que se comparan para detectar una caída de ventas. */
  ventanaTendenciaDias: number;
  /** Caída relativa a partir de la cual se avisa (0,4 = −40 %). */
  caidaMinima: number;
  /** Margen bruto por debajo del cual un producto preocupa. */
  margenMinimo: number;
  /** Margen al que se aspira; sirve para medir lo que se deja de ganar. */
  margenObjetivo: number;
  /** Días sin comprar tras los que un cliente se considera inactivo. */
  diasClienteInactivo: number;
  /** Días que una reserva puede estar quieta antes de ser sospechosa. */
  diasReservaEstancada: number;
  /** Días que algo puede estar en cuarentena sin resolverse. */
  diasCuarentenaProlongada: number;
  /** Valor mínimo en pesos para que un exceso de stock merezca una alerta. */
  valorMinimoSobrestock: number;
  /** Unidades mínimas para que un traslado compense el viaje. */
  minimoTraslado: number;
  /** Alertas como máximo por regla, ordenadas por impacto. */
  limitePorRegla: number;
  /** Recomendaciones que se muestran por sede en el tablero del día. */
  topPorSede: number;
}

export const UMBRALES: UmbralesAlertas = {
  ventanaDemandaDias: 30,
  diasCoberturaMinima: 14,
  diasCoberturaExcesiva: 180,
  diasReposicion: 7,
  ventanaTendenciaDias: 30,
  caidaMinima: 0.4,
  margenMinimo: 0.18,
  margenObjetivo: 0.25,
  diasClienteInactivo: 60,
  diasReservaEstancada: 15,
  diasCuarentenaProlongada: 30,
  valorMinimoSobrestock: 500_000,
  minimoTraslado: 5,
  limitePorRegla: 200,
  topPorSede: 10,
};

/** Severidades ordenadas de más a menos grave. El orden ES el criterio. */
export const ORDEN_SEVERIDAD = ["CRITICA", "ALTA", "MEDIA", "BAJA"] as const;
export type Severidad = (typeof ORDEN_SEVERIDAD)[number];

/** Peso de cada severidad al puntuar. Multiplica al impacto económico. */
export const PESO_SEVERIDAD: Record<Severidad, number> = {
  CRITICA: 2.0,
  ALTA: 1.5,
  MEDIA: 1.0,
  BAJA: 0.6,
};

/**
 * Severidad a partir del impacto económico y de la urgencia.
 *
 * Los cortes son en pesos y deliberadamente redondos: el objetivo no es
 * clasificar con precisión sino separar "esto cuesta dinero de verdad" de "esto
 * puede esperar". `urgente` sube un escalón — un problema barato pero inminente
 * merece más atención que uno caro pero lejano.
 */
export function severidadPorImpacto(
  impacto: number,
  urgente = false,
): Severidad {
  const base: Severidad =
    impacto >= 5_000_000 ? "CRITICA"
    : impacto >= 1_000_000 ? "ALTA"
    : impacto >= 200_000 ? "MEDIA"
    : "BAJA";
  if (!urgente) return base;
  const i = ORDEN_SEVERIDAD.indexOf(base);
  return ORDEN_SEVERIDAD[Math.max(0, i - 1)];
}

/**
 * Confianza de una recomendación según cuántas ventas la sustentan.
 *
 * Una recomendación apoyada en dos ventas no vale lo mismo que una apoyada en
 * doscientas, y quien decide tiene derecho a saberlo. Sin esto, el tablero
 * presentaría con el mismo aplomo una certeza y una corazonada.
 */
export function confianzaPorMuestra(
  ventasEnVentana: number,
): "ALTA" | "MEDIA" | "BAJA" {
  if (ventasEnVentana >= 30) return "ALTA";
  if (ventasEnVentana >= 8) return "MEDIA";
  return "BAJA";
}

/** Formatea pesos para los textos de las alertas. */
export const pesos = (n: number): string =>
  "$" + Math.round(n).toLocaleString("es-CO");

/** Redondea a dos decimales, que es como se guardan los importes. */
export const dosDecimales = (n: number): number =>
  Math.round(n * 100) / 100;
