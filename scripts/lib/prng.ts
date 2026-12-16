/**
 * Generador pseudoaleatorio determinista para los seeds.
 *
 * ── Por qué existe ───────────────────────────────────────────────────────────
 *
 * Los seeds usaban `Math.random()`, que no admite semilla. Dos ejecuciones daban
 * bases distintas: no se podía reproducir un caso, comparar dos corridas ni
 * demostrar que un cambio en el generador era el causante de una diferencia.
 *
 * `mulberry32` es un PRNG de 32 bits de estado, sin dependencias y con la misma
 * salida en cualquier plataforma donde corra Node. No es criptográfico y no debe
 * usarse para nada que necesite imprevisibilidad: aquí lo que se quiere es
 * justo lo contrario.
 *
 * ── Dónde puede usarse ───────────────────────────────────────────────────────
 *
 * SOLO bajo `scripts/`. Nada de `src/` debe importarlo: el runtime no siembra
 * datos y un generador determinista en producción sería un fallo de seguridad,
 * no una comodidad. Hay una prueba que falla si aparece un import desde `src/`.
 */

/** Semilla por defecto. Documentada también en `.env.example` y en cada seed. */
export const SEMILLA_POR_DEFECTO = 20260903;

/**
 * PRNG de 32 bits. Estado interno propio: dos instancias con la misma semilla
 * producen exactamente la misma secuencia, y no se interfieren entre sí.
 */
export function mulberry32(semilla: number): () => number {
  let a = semilla >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Rng {
  /** Real en [min, max). */
  rnd(min: number, max: number): number;
  /** Entero en [min, max], ambos incluidos. */
  rndInt(min: number, max: number): number;
  /** Un elemento cualquiera del array. */
  pick<T>(a: readonly T[]): T;
  /** True con probabilidad `p`. Sustituye a `Math.random() < p`. */
  chance(p: number): boolean;
  /**
   * Un elemento según pesos relativos. `pesos[i]` corresponde a `items[i]`.
   * Los pesos no necesitan sumar 1: se normalizan.
   */
  pickPonderado<T>(items: readonly T[], pesos: readonly number[]): T;
  /**
   * `n` elementos DISTINTOS, muestreo sin reemplazo ponderado (Efraimidis-
   * Spirakis: clave = u^(1/peso), se toman las n claves mayores).
   *
   * Ojo: el muestreo sin reemplazo comprime las probabilidades marginales hacia
   * la uniforme según crece `n`. Sirve para inclinar la elección, no para
   * garantizar una distribución exacta. Cuando hace falta exactitud —el reparto
   * de ventas por sede— se usa un reparto por cuotas, no esta función.
   */
  muestraPonderada<T>(items: readonly T[], pesos: readonly number[], n: number): T[];
  /** Baraja una copia del array (Fisher-Yates). No muta el original. */
  barajar<T>(a: readonly T[]): T[];
  /** Redondeo monetario a dos decimales. */
  money(n: number): number;
}

/** Construye el juego de utilidades sobre una secuencia sembrada. */
export function crearRng(semilla: number): Rng {
  const next = mulberry32(semilla);

  const rnd = (min: number, max: number) => next() * (max - min) + min;
  const rndInt = (min: number, max: number) => Math.floor(rnd(min, max + 1));

  const pickPonderado = <T>(items: readonly T[], pesos: readonly number[]): T => {
    if (items.length === 0) throw new Error("pickPonderado: lista vacía");
    if (items.length !== pesos.length) {
      throw new Error(
        `pickPonderado: ${items.length} elementos y ${pesos.length} pesos`,
      );
    }
    const total = pesos.reduce((a, b) => a + b, 0);
    if (total <= 0) throw new Error("pickPonderado: los pesos suman 0");
    let r = next() * total;
    for (let i = 0; i < items.length; i++) {
      r -= pesos[i];
      if (r <= 0) return items[i];
    }
    // Solo alcanzable por error de redondeo en coma flotante.
    return items[items.length - 1];
  };

  return {
    rnd,
    rndInt,
    pick: <T>(a: readonly T[]): T => a[rndInt(0, a.length - 1)],
    chance: (p: number) => next() < p,
    pickPonderado,

    muestraPonderada<T>(items: readonly T[], pesos: readonly number[], n: number): T[] {
      const claves = items.map((item, i) => ({
        item,
        // peso 0 -> clave 0: solo entra si no hay candidatos con peso.
        clave: pesos[i] > 0 ? Math.pow(next(), 1 / pesos[i]) : 0,
      }));
      claves.sort((a, b) => b.clave - a.clave);
      return claves.slice(0, Math.min(n, claves.length)).map((c) => c.item);
    },

    barajar<T>(a: readonly T[]): T[] {
      const copia = [...a];
      for (let i = copia.length - 1; i > 0; i--) {
        const j = rndInt(0, i);
        [copia[i], copia[j]] = [copia[j], copia[i]];
      }
      return copia;
    },

    money: (n: number) => Math.round(n * 100) / 100,
  };
}

/**
 * Resuelve la semilla efectiva. Prioridad, de mayor a menor:
 *
 *   1. `--semilla=N` en la línea de órdenes
 *   2. la variable de entorno `SEED_ALEATORIO` (valor NO secreto)
 *   3. `SEMILLA_POR_DEFECTO`
 *
 * Recibe `argv` y `env` por parámetro en vez de leer los globales, para poder
 * probarla sin tocar el proceso.
 */
export function resolverSemilla(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const arg = argv.find((a) => a.startsWith("--semilla="));
  const crudo = arg ? arg.slice("--semilla=".length) : env.SEED_ALEATORIO;

  if (crudo === undefined || crudo.trim() === "") return SEMILLA_POR_DEFECTO;

  const n = Number(crudo);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new Error(
      `Semilla inválida: "${crudo}". Debe ser un entero >= 0 ` +
        `(--semilla=N o SEED_ALEATORIO=N).`,
    );
  }
  return n;
}

/**
 * Reparte `total` unidades entre categorías según `pesos`, de forma EXACTA:
 * las cuotas suman `total` sin sobrar ni faltar.
 *
 * Método de los restos mayores. Es lo que garantiza que las ventas por sede
 * queden dentro del margen aprobado: un sorteo ponderado converge a los pesos
 * pero no los clava, y con un margen de ±1,5 puntos eso no basta.
 */
export function repartirPorCuotas(
  total: number,
  pesos: readonly number[],
): number[] {
  const suma = pesos.reduce((a, b) => a + b, 0);
  if (suma <= 0) throw new Error("repartirPorCuotas: los pesos suman 0");

  const exactos = pesos.map((p) => (total * p) / suma);
  const base = exactos.map(Math.floor);
  let restante = total - base.reduce((a, b) => a + b, 0);

  // Los `restante` mayores restos reciben una unidad extra.
  const orden = exactos
    .map((e, i) => ({ i, resto: e - Math.floor(e) }))
    .sort((a, b) => b.resto - a.resto);

  for (let k = 0; k < orden.length && restante > 0; k++, restante--) {
    base[orden[k].i]++;
  }
  return base;
}
