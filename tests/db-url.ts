import "dotenv/config";

// Deriva la URL de la BD de test a partir de DATABASE_URL, añadiendo el sufijo
// `_test` al nombre de la base. Se puede sobrescribir por completo con
// TEST_DATABASE_URL si se prefiere apuntar a otro servidor.
//
// Motivo del sufijo obligatorio: los tests VACÍAN tablas. Sin este guard, correr
// `npm test` con el .env de desarrollo destruiría el escenario oficial de pruebas
// (15.000 productos, 3.800 ventas) que cuesta minutos regenerar.
export const resolveTestDatabaseUrl = (): string => {
  const explicit = process.env.TEST_DATABASE_URL;
  const base = process.env.DATABASE_URL;

  if (!explicit && !base) {
    throw new Error(
      "Falta DATABASE_URL (o TEST_DATABASE_URL). Configura .env antes de correr los tests.",
    );
  }

  const url = new URL(explicit ?? base!);

  if (!explicit) {
    // pathname viene como "/bot_inventario" → "/bot_inventario_test"
    url.pathname = `${url.pathname.replace(/\/$/, "")}_test`;
  }

  assertSafe(url);
  return url.toString();
};

// Las constantes se IMPORTAN del guard de los seeds en vez de repetirse. Dos
// listas de puertos y de bases protegidas acaban divergiendo, y la que se quede
// atrás será justo la que proteja menos.
import {
  HOSTS_LOCALES,
  PUERTO_ESPERADO,
  BASES_PROHIBIDAS,
} from "../scripts/db-guard";

const REMOTE_HINTS = /supabase|neon|render|railway|amazonaws|azure/i;

/**
 * Cuatro cerrojos independientes: nombre, ubicación, puerto y lista negra.
 *
 * ── El agujero que faltaba, y por qué importaba ──────────────────────────────
 *
 * Hasta aquí se comprobaban dos: sufijo `_test` y host local. Eso dejaba pasar
 * el caso peligroso de verdad, exactamente el mismo que `db-guard.ts` describe
 * para los seeds: **Plataforma también está en localhost**. Con la
 * `DATABASE_URL` apuntando a `plataforma`, el sufijo producía `plataforma_test`,
 * que es local y termina en `_test` — los dos cerrojos abiertos a la vez. Y los
 * tests VACÍAN tablas.
 *
 * El guard de los seeds ya exigía host, puerto y nombre; el de los tests solo
 * dos de los tres, pese a que ambos borran. La asimetría no tenía justificación
 * y es la que se cierra aquí.
 *
 * El puerto se exige escrito: sin él Postgres asume 5432, que es el de
 * Plataforma, no el del piloto.
 */
function assertSafe(url: URL): void {
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));

  if (!dbName.endsWith("_test")) {
    throw new Error(
      `⛔ La BD de test debe llamarse *_test (recibido: "${dbName}"). Abortado sin tocar nada.`,
    );
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!HOSTS_LOCALES.includes(host) || REMOTE_HINTS.test(url.host)) {
    throw new Error(
      `⛔ Los tests solo corren contra un Postgres local (recibido host: "${url.hostname}"). Abortado.`,
    );
  }

  const puerto = url.port === "" ? 5432 : Number(url.port);
  if (puerto !== PUERTO_ESPERADO) {
    throw new Error(
      `⛔ El puerto es ${puerto} y el del piloto es ${PUERTO_ESPERADO}. ` +
        `El 5432 es el de Plataforma. Abortado sin tocar nada.`,
    );
  }

  // Se compara el nombre SIN el sufijo: la base peligrosa es `plataforma`, y la
  // que llegaría aquí es `plataforma_test`. Comparar la cadena entera contra la
  // lista no habría encontrado nada — y esa es precisamente la forma en que
  // este control se puede escribir y no servir para nada.
  const origen = dbName.slice(0, -"_test".length);
  if (BASES_PROHIBIDAS.includes(origen)) {
    throw new Error(
      `⛔ "${dbName}" deriva de "${origen}", que es una base protegida. Abortado.`,
    );
  }
}
