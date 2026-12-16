/**
 * Topes de la ejecución automática.
 *
 * ── Por qué existen ──────────────────────────────────────────────────────────
 *
 * Desde el Bloque 1C el sistema mueve mercancía sin que nadie apruebe nada. Un
 * error de cálculo, un dataset raro o una regla mal calibrada no producen un
 * mensaje feo: producen stock en el sitio equivocado, y deshacerlo cuesta
 * camiones. Estos cuatro números son el freno.
 *
 * No son optimizaciones ni afinado de rendimiento. Son la respuesta a "¿cuánto
 * daño puede hacer una sola corrida antes de que alguien la mire?".
 *
 * ── Por qué están juntos y en un objeto ──────────────────────────────────────
 *
 * Igual que los umbrales de las alertas: ninguno es una verdad del negocio,
 * todos los acabará ajustando cada cliente, y tenerlos juntos hace que se
 * revisen de una ojeada. Cuando llegue la configuración por cliente, este
 * objeto pasa a ser el valor por defecto.
 */

export interface LimitesEjecucion {
  /** Traslados como máximo por corrida. */
  maxTrasladosPorCorrida: number;
  /** Órdenes de compra como máximo por corrida. */
  maxOrdenesPorCorrida: number;
  /**
   * Valor total en pesos que una corrida puede mover.
   *
   * Se comprueba ANTES de cada operación y con lo ya movido acumulado: en
   * cuanto la siguiente no cabe, la corrida se detiene. No se ejecuta "casi
   * todo y luego avisamos".
   */
  maxValorTotalMovido: number;
  /**
   * Por encima de esto, un traslado no se ejecuta solo.
   *
   * No se salta ni se descarta: se crea en PENDIENTE_APROBACION esperando que
   * una persona lo autorice. La decisión deja de ser operativa y pasa a ser de
   * negocio, y quien responde por ella tiene derecho a verla antes.
   */
  maxValorPorTraslado: number;
}

/**
 * Los valores por defecto, en pesos colombianos.
 *
 * Cincuenta millones por corrida y diez por traslado. El tope por traslado es
 * el que de verdad protege: por encima de él nada se mueve sin que una persona
 * firme, así que el de corrida solo acota cuántas operaciones ya autorizadas
 * por política caben juntas antes de parar.
 *
 * Son deliberadamente conservadores para un sistema que mueve mercancía sola.
 * Es más fácil subirlos cuando se haya ganado la confianza que explicar por qué
 * una noche se movieron cien millones sin que nadie lo viera.
 *
 * ── Por qué está congelado ──────────────────────────────────────────────────
 *
 * `Object.freeze` no es decorativo. Estos números son una política del
 * servidor, no una preferencia de quien llama: un módulo que pudiera escribir
 * `LIMITES.maxValorPorTraslado = 999999999` desactivaría la aprobación manual
 * de todo el sistema con una línea, y nada en el registro diría qué pasó.
 *
 * Los ejecutores siguen aceptando `limites` en sus opciones internas para que
 * las pruebas puedan estrechar los topes, pero la superficie HTTP no expone ese
 * camino: los controladores llaman a funciones cuya firma no tiene dónde
 * ponerlos.
 */
export const LIMITES_OPERATIVOS: Readonly<LimitesEjecucion> = Object.freeze({
  maxTrasladosPorCorrida: 25,
  maxOrdenesPorCorrida: 10,
  maxValorTotalMovido: 50_000_000,
  maxValorPorTraslado: 10_000_000,
});

/**
 * Alias histórico. Se conserva para no reescribir las pruebas que ya lo usan.
 *
 * Apunta al MISMO objeto congelado, no a una copia: si apuntara a una copia,
 * una prueba podría pasar contra unos límites y la producción correr con otros.
 */
export const LIMITES = LIMITES_OPERATIVOS;

/** Modo en el que corre un ejecutor. */
export type ModoEjecucion = "SIMULACION" | "REAL";

/** Cómo terminó una corrida. */
export type EstadoEjecucion = "EXITOSO" | "PARCIAL" | "FALLIDO";

/**
 * Una advertencia de la corrida: algo que quien la revise debe saber.
 *
 * No son errores. Un traslado que espera aprobación o uno que no cabe en el
 * tope no han fallado; simplemente no se hicieron, y por un motivo que hay que
 * poder leer sin abrir la base de datos.
 */
export interface Advertencia {
  tipo:
    | "REQUIERE_APROBACION"
    | "TOPE_DE_CORRIDA"
    | "STOCK_BAJO_EN_ORIGEN"
    | "SIN_PROVEEDOR"
    | "VALIDACION";
  mensaje: string;
  recomendacionId?: number;
}
