/**
 * Ancla temporal de los seeds.
 *
 * ── Qué problema resuelve ────────────────────────────────────────────────────
 *
 * Los dos seeds calculaban su ancla así:
 *
 *     const ANCLA = (() => { const d = new Date(); d.setHours(0,0,0,0); return d.getTime(); })();
 *
 * El inicio del día natural en curso. Eso hace que dos corridas del MISMO día
 * coincidan, que era el objetivo, pero también que la misma semilla en días
 * distintos produzca fechas distintas. Y como cada seed evaluaba su propia
 * constante, dos scripts lanzados a caballo de la medianoche podían anclarse a
 * días diferentes dentro de la misma regeneración.
 *
 * Se comprobó en el Bloque R3: la demo, sembrada el 3 de septiembre, abre su
 * inventario el 7 de marzo; el ensayo, sembrado el 5, lo abre el 9. Con eso, el
 * canon de un día no se puede volver a fabricar al día siguiente.
 *
 * Ahora la fecha puede fijarse: `--fecha-referencia=2026-09-05`.
 *
 * ── Zona horaria ─────────────────────────────────────────────────────────────
 *
 * `America/Bogota`, fijada explícitamente y no heredada de la máquina. Colombia
 * no aplica horario de verano, así que el desfase es −05:00 todo el año y la
 * medianoche local es siempre las 05:00 UTC. Esa constancia es lo que permite
 * calcularla con aritmética y sin depender de la configuración regional del
 * equipo donde corra el seed: la misma orden da el mismo instante en cualquier
 * máquina, que es justo lo que "reproducible" significa.
 *
 * Si el negocio se moviera a una zona con horario de verano, esta cuenta
 * dejaría de valer y habría que resolver el desfase con `Intl`. Se documenta
 * aquí para que el día que ocurra no haya que deducirlo.
 *
 * ── Qué pasa si no se pasa el parámetro ──────────────────────────────────────
 *
 * Se conserva el comportamiento de siempre: el inicio del día natural en curso.
 * A propósito. El dataset se ancla a un pasado fijo solo cuando alguien lo pide
 * para reproducir un canon concreto; para sembrar una demo del día a día
 * interesa lo contrario, que las ventas caigan dentro de la ventana de 30 días
 * que mira el tablero. Anclar siempre a una fecha fija dejaría el tablero vacío
 * al cabo de unas semanas.
 */

/** Desfase fijo de `America/Bogota` respecto a UTC, en minutos. */
export const OFFSET_BOGOTA_MIN = -5 * 60;

/** Nombre de la zona, para poder anunciarlo en la salida del seed. */
export const ZONA_HORARIA = "America/Bogota";

/** La bandera que fija el ancla. */
export const BANDERA_FECHA = "--fecha-referencia=";

export class FechaReferenciaInvalida extends Error {
  constructor(crudo: string, motivo: string) {
    super(
      `Fecha de referencia inválida: "${crudo}". ${motivo} ` +
        `Formato esperado: ${BANDERA_FECHA}YYYY-MM-DD.`,
    );
    this.name = "FechaReferenciaInvalida";
  }
}

/**
 * Medianoche de `aaaa-mm-dd` en `America/Bogota`, como instante absoluto.
 *
 * Se construye desde UTC y se corrige por el desfase, en lugar de usar
 * `new Date(texto)`: ese constructor interpreta "2026-09-05" como medianoche
 * UTC —no local— y además cambia de criterio según el formato exacto de la
 * cadena. Aquí la ambigüedad no es aceptable.
 */
export function medianocheEnBogota(anio: number, mes: number, dia: number): number {
  return Date.UTC(anio, mes - 1, dia) - OFFSET_BOGOTA_MIN * 60_000;
}

/**
 * Resuelve el ancla temporal efectiva. Prioridad, de mayor a menor:
 *
 *   1. `--fecha-referencia=YYYY-MM-DD` en la línea de órdenes
 *   2. la variable de entorno `SEED_FECHA_REFERENCIA` (valor NO secreto)
 *   3. el inicio del día natural en curso, en la zona de la máquina
 *
 * Recibe `argv` y `env` por parámetro, igual que `resolverSemilla`, para poder
 * probarla sin tocar el proceso.
 *
 * Devuelve también `explicita`, que es lo que el seed anuncia en su cabecera:
 * si es `false`, la corrida NO es reproducible entre días distintos y quien la
 * lea debe saberlo.
 */
export function resolverFechaReferencia(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): { ancla: number; iso: string; explicita: boolean } {
  const arg = argv.find((a) => a.startsWith(BANDERA_FECHA));
  const crudo = arg ? arg.slice(BANDERA_FECHA.length) : env.SEED_FECHA_REFERENCIA;

  if (crudo === undefined || crudo.trim() === "") {
    // Sin parámetro: el inicio del día natural en curso, como hasta ahora.
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return { ancla: d.getTime(), iso: isoDe(d.getTime()), explicita: false };
  }

  const texto = crudo.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(texto);
  if (!m) {
    throw new FechaReferenciaInvalida(texto, "No tiene la forma YYYY-MM-DD.");
  }

  const anio = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (mes < 1 || mes > 12) {
    throw new FechaReferenciaInvalida(texto, `El mes ${mes} no existe.`);
  }
  if (dia < 1 || dia > 31) {
    throw new FechaReferenciaInvalida(texto, `El día ${dia} no existe.`);
  }

  const ancla = medianocheEnBogota(anio, mes, dia);

  // Rechaza fechas que el calendario no tiene —31 de febrero, 31 de abril—.
  // `Date.UTC` las desborda al mes siguiente en silencio, así que la única
  // manera de detectarlas es comprobar que el día sobrevivió al viaje de ida.
  const comprobar = new Date(ancla + OFFSET_BOGOTA_MIN * 60_000);
  if (
    comprobar.getUTCFullYear() !== anio ||
    comprobar.getUTCMonth() + 1 !== mes ||
    comprobar.getUTCDate() !== dia
  ) {
    throw new FechaReferenciaInvalida(texto, "Esa fecha no existe en el calendario.");
  }

  return { ancla, iso: texto, explicita: true };
}

/** `YYYY-MM-DD` del instante dado, leído en la zona de Bogotá. */
function isoDe(ms: number): string {
  const d = new Date(ms + OFFSET_BOGOTA_MIN * 60_000);
  return [
    d.getUTCFullYear(),
    String(d.getUTCMonth() + 1).padStart(2, "0"),
    String(d.getUTCDate()).padStart(2, "0"),
  ].join("-");
}
