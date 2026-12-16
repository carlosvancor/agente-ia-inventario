/**
 * Guardian del seed sintetico.
 *
 * ── Que protege, y de que ────────────────────────────────────────────────────
 *
 * `seed_sintetico_15000.ts` empieza borrando: `deleteMany()` sobre siete
 * modelos y reinicio de secuencias. Contra la base correcta es lo que se espera.
 * Contra la equivocada es una perdida de datos.
 *
 * El guardian anterior comprobaba solo el HOST — que la URL apuntara a
 * localhost y no a Supabase, Neon o Railway. Eso dejaba abierto el caso
 * peligroso de verdad: `plataforma` tambien esta en localhost. Con la
 * DATABASE_URL mal puesta, el seed habria borrado siete tablas de Plataforma y
 * el guardian lo habria dejado pasar.
 *
 * Ahora se exigen TRES condiciones a la vez -- host, puerto y nombre de base --
 * y ademas se rechazan por nombre las bases que conviven en esta maquina.
 *
 * ── Demo y ensayo ────────────────────────────────────────────────────────────
 *
 * Hay dos bases legitimas: `bot_inventario` (demo) y `bot_inventario_ensayo`
 * (desechable). El ensayo se acepta sin mas; la demo exige `--confirmar-demo`.
 *
 * Esto invierte el peligro. Antes, la unica base permitida era la de demo: una
 * DATABASE_URL mal puesta apuntaba por defecto a lo que mas dolia perder. Ahora
 * el destino comodo es el inofensivo, y destruir la demo requiere escribirlo.
 *
 * ── Por que es una funcion pura ──────────────────────────────────────────────
 *
 * Recibe la URL como parametro en vez de leer `process.env`. Asi se puede
 * probar sin entorno, sin `.env` y sin PostgreSQL: se le pasan cadenas y se
 * comprueba que acepta o rechaza. El guardian anterior vivia dentro del script
 * del seed, que se autoejecuta al importarlo, y por eso no tenia ni una prueba.
 */

/** Hosts que se consideran locales. */
export const HOSTS_LOCALES = ["localhost", "127.0.0.1", "::1"];

/** El unico puerto del Postgres propio del piloto. */
export const PUERTO_ESPERADO = 5433;

/**
 * La base de DEMO: la que se ensena a clientes y la unica cuya perdida cuesta
 * una regeneracion completa. Escribir en ella exige la bandera explicita
 * `--confirmar-demo`; sin ella el guardian aborta antes de tocar nada.
 */
export const BASE_DEMO = "bot_inventario";

/** La base de ENSAYO: desechable, se borra y se recrea sin consecuencias. */
export const BASE_ENSAYO = "bot_inventario_ensayo";

/**
 * Copias desechables donde se ENSAYA una regeneracion antes de hacerla de
 * verdad.
 *
 * ── Por que existen ──────────────────────────────────────────────────────────
 *
 * Regenerar la demo se ensaya primero sobre una copia restaurada de ella, para
 * ver como se comporta el seed contra datos que YA estan ahi. El ensayo normal
 * no sirve para eso: se siembra siempre sobre una base recien creada y vacia,
 * asi que no ejercita el `limpiar()` contra las tablas que solo tiene la demo
 * -usuarios, permisos, metricas-.
 *
 * Sin estos nombres en la lista, el guardian rechazaba la copia y la unica
 * forma de ensayar la regeneracion era hacerla directamente sobre la demo. Es
 * decir: la estrictez empujaba justo hacia lo que se queria evitar.
 *
 * Son desechables por construccion -se crean y se borran en el mismo bloque de
 * trabajo- y por eso no exigen bandera, igual que el ensayo.
 */
export const BASES_EFIMERAS = [
  "bot_inventario_r4b_copia",
  "bot_inventario_r4b_rollback",
];

/**
 * Las unicas bases sobre las que un seed puede escribir.
 *
 * El ensayo va primero a proposito: es el destino sin friccion. Antes, la unica
 * base permitida era la de demo, asi que una DATABASE_URL mal puesta apuntaba
 * por defecto a lo que mas dolia perder. Ahora el camino facil es el inofensivo
 * y destruir la demo exige un gesto escrito.
 *
 * La demo sigue siendo la unica que pide `--confirmar-demo`. Anadir las copias
 * de ensayo no afloja ese cerrojo: son nombres propios, no un patron, asi que
 * ninguna base nueva entra aqui sin que alguien la escriba.
 */
export const BASES_PERMITIDAS = [BASE_ENSAYO, ...BASES_EFIMERAS, BASE_DEMO];

/** Bandera obligatoria para cualquier escritura contra la base de demo. */
export const BANDERA_DEMO = "--confirmar-demo";

/**
 * Bases que conviven en esta maquina y que el seed NO debe tocar jamas.
 * Se listan por nombre ademas de exigir `BASES_PERMITIDAS`: la comprobacion
 * positiva ya bastaria, pero un rechazo explicito hace que el mensaje de error
 * diga cual era el peligro en vez de un generico "base incorrecta".
 */
export const BASES_PROHIBIDAS = [
  "plataforma",
  "postgres",
  "plataforma_hibrida",
  "template0",
  "template1",
];

/** Proveedores gestionados: si aparecen, la URL no es local por definicion. */
const PISTAS_REMOTAS = /supabase|neon|render|railway|amazonaws|azure|heroku|planetscale/i;

export class DbGuardError extends Error {
  constructor(motivo: string) {
    super(`⛔ ABORTADO: ${motivo} No se toco nada.`);
    this.name = "DbGuardError";
  }
}

/**
 * Valida que la URL apunte a una base permitida del piloto y a ninguna otra, y
 * devuelve el nombre de esa base.
 *
 * `argv` sirve para detectar `--confirmar-demo`. Se recibe por parametro, igual
 * que la URL, para que la funcion siga siendo pura y probable sin proceso.
 *
 * Lanza `DbGuardError` si no. El mensaje nombra el host, el puerto o la base
 * -datos de configuracion, no secretos- y NUNCA incluye la credencial: por eso
 * no se interpola la URL completa en ningun texto de error.
 */
export function assertLocalDb(
  url: string | undefined,
  argv: readonly string[] = [],
): string {
  if (!url || url.trim() === "") {
    throw new DbGuardError("falta DATABASE_URL.");
  }

  if (PISTAS_REMOTAS.test(url)) {
    throw new DbGuardError("la URL apunta a un proveedor gestionado.");
  }

  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DbGuardError("DATABASE_URL no es una URL valida.");
  }

  if (!/^postgres(ql)?:$/.test(u.protocol)) {
    throw new DbGuardError(`protocolo inesperado (${u.protocol}).`);
  }

  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!HOSTS_LOCALES.includes(host)) {
    throw new DbGuardError(`el host no es local (${host}).`);
  }

  // Sin puerto explicito, Postgres asume 5432 -- que es justo el de Plataforma.
  // Por eso se exige que venga escrito.
  const puerto = u.port === "" ? 5432 : Number(u.port);
  if (puerto !== PUERTO_ESPERADO) {
    throw new DbGuardError(
      `el puerto es ${puerto} y el del piloto es ${PUERTO_ESPERADO}. ` +
        `El 5432 es el de Plataforma.`,
    );
  }

  const base = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (BASES_PROHIBIDAS.includes(base)) {
    throw new DbGuardError(`"${base}" es una base protegida.`);
  }
  if (!BASES_PERMITIDAS.includes(base)) {
    throw new DbGuardError(
      `la base es "${base}" y el seed solo escribe en ` +
        `${BASES_PERMITIDAS.map((b) => `"${b}"`).join(" o ")}.`,
    );
  }

  // El cerrojo final. Llegar hasta aqui significa que la URL es local, del
  // puerto correcto y de una base permitida -- exactamente la situacion en la
  // que un error de destino pasa desapercibido, porque todo "parece bien".
  if (base === BASE_DEMO && !argv.includes(BANDERA_DEMO)) {
    throw new DbGuardError(
      `"${base}" es la base de DEMO y borrarla cuesta una regeneracion ` +
        `completa. Si de verdad quieres escribir en ella, anade ` +
        `${BANDERA_DEMO}. Para ensayar sin riesgo usa "${BASE_ENSAYO}".`,
    );
  }

  return base;
}
