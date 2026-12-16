/**
 * Parámetros del catálogo compartidos por los dos seeds.
 *
 * Viven aquí y no dentro de `seed_sintetico_15000.ts` porque ese archivo
 * ejecuta `main()` al importarse: cualquier `import` desde el seed comercial
 * lanzaría una segunda siembra. Un módulo de solo constantes no tiene ese
 * problema y evita que los dos scripts se desincronicen en silencio.
 */

/** Productos del catálogo sintético. */
export const N_PRODUCTOS = 15_000;

/** Candidatos a TRASLADO: ids impares 1..500. */
export const N_DESBALANCE = 250;
/** Candidatos a REMATE: ids pares 2..500. */
export const N_REMATE = 250;
/** Productos con rotación variada, la cola larga de la demo. */
export const N_ROTANTES = 2_000;

/**
 * Los primeros ids del catálogo están reservados a los escenarios de rotación.
 *
 * Las ventas comerciales tienen que EXCLUIRLOS: una venta cualquiera sobre la
 * sucursal "parada" de un candidato a traslado lo desclasificaría, y el caso
 * dejaría de verse en la demo.
 */
export const PRODUCTOS_ESCENARIO = N_DESBALANCE + N_REMATE + N_ROTANTES;

/** Ventana de la historia comercial, en días. */
export const VENTANA_COMERCIAL_DIAS = 180;

/** Ventana de rotación; debe coincidir con VENTANA_ROTACION_DIAS del backend. */
export const VENTANA_ROTACION_DIAS = 30;

// ── Comportamiento comercial aprobado por el propietario ─────────────────────

/** Proporción de ventas ligadas a un cliente. El resto son de mostrador. */
export const COBERTURA_CLIENTE = 0.35;

/** De las compras de un cliente, cuántas caen en su sede habitual. */
export const PCT_SEDE_PREFERIDA = 0.75;

/**
 * Cuántas caen en otra sede del mismo departamento.
 *
 * Solo seis sedes tienen hermana (Bogotá ×2, Antioquia ×2, Valle ×2). Para las
 * otras nueve no existe "sede cercana razonable", así que este porcentaje se
 * suma al de la sede habitual: un cliente de Pasto no tiene dónde más comprar
 * cerca, y mandarlo a Barranquilla sería justo el sinsentido que se corrige.
 */
export const PCT_SEDE_HERMANA = 0.18;

/** Excepción nacional: un viaje, una compra puntual en otra ciudad. */
export const PCT_SEDE_NACIONAL = 0.07;
