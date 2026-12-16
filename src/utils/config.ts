import fs from "fs";
import path from "path";
import { AUTH_ENFORCED } from "./auth";

export interface ClientConfig {
  clientName: string;
  /**
   * Dónde está desplegado, si alguien lo ha declarado. Cadena vacía = no se
   * sabe, y entonces no se anuncia nada.
   */
  hostingProvider: string;
  /** Qué base usa, si alguien lo ha declarado. Vacío = no se sabe. */
  databaseProvider: string;
}

/**
 * Valores por defecto.
 *
 * ── Por qué el hosting y la base están vacíos ────────────────────────────────
 *
 * Porque antes decían "Railway" y "Supabase", y el proceso no tiene forma de
 * comprobarlo: son texto de configuración, no algo que se mire. El piloto lleva
 * meses corriendo en local contra su propio PostgreSQL mientras el banner de
 * arranque anunciaba una infraestructura gestionada que no existía. Nadie lo
 * notó porque un banner no se lee, se ojea.
 *
 * Un valor por defecto debe expresar lo que se sabe, y aquí no se sabe nada.
 * Vacío significa "no declarado", y quien imprime el banner se lo salta en vez
 * de rellenarlo con una suposición.
 */
const DEFAULTS: ClientConfig = {
  clientName: "Inventario",
  hostingProvider: "",
  databaseProvider: "",
};

const loadClientConfig = (): ClientConfig => {
  try {
    const file = path.join(process.cwd(), "config", "client.config.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    return {
      clientName: raw.clientName || DEFAULTS.clientName,
      hostingProvider: raw.hostingProvider || DEFAULTS.hostingProvider,
      databaseProvider: raw.databaseProvider || DEFAULTS.databaseProvider,
    };
  } catch {
    console.warn(
      "⚠️  No se pudo leer config/client.config.json; usando valores por defecto.",
    );
    return DEFAULTS;
  }
};

export const clientConfig = loadClientConfig();

/**
 * La línea de identidad que se imprime al arrancar.
 *
 * Solo nombra lo que está declarado. Si el hosting o la base no lo están, no
 * aparecen: es preferible un banner corto a uno completo y falso. Se exporta
 * para poder probarla sin arrancar el servidor.
 */
export const bannerCliente = (c: ClientConfig = clientConfig): string =>
  [
    `👤 Cliente: ${c.clientName}`,
    c.hostingProvider ? `Hosting: ${c.hostingProvider}` : null,
    c.databaseProvider ? `BD: ${c.databaseProvider}` : null,
  ]
    .filter(Boolean)
    .join(" | ");

// Subconjunto SEGURO para el frontend. Nunca incluir claudeApiKey ni secretos:
// la API Key de Claude vive solo en la variable de entorno CLAUDE_API_KEY (backend).
export const publicClientConfig = {
  clientName: clientConfig.clientName,
  // El frontend usa esto para exigir login cuando el enforcement está activo.
  authRequired: AUTH_ENFORCED,
};
