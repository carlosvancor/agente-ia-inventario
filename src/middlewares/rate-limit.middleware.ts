import rateLimit from "express-rate-limit";

const IS_PROD = process.env.NODE_ENV === "production";
const n = (v: string | undefined, def: number) => (v ? Number(v) : def);
const msg = (m: string) => ({ error: m });

// Límite base global por IP. Configurable por ENV; más laxo en desarrollo.
export const globalLimiter = rateLimit({
  windowMs: 60_000,
  max: n(process.env.RATE_LIMIT_GLOBAL, IS_PROD ? 120 : 1000),
  standardHeaders: true,
  legacyHeaders: false,
  message: msg("Demasiadas peticiones, intenta de nuevo en un momento."),
});

// Login: estricto para frenar fuerza bruta de credenciales.
export const loginLimiter = rateLimit({
  windowMs: 60_000,
  max: n(process.env.RATE_LIMIT_LOGIN, IS_PROD ? 10 : 100),
  standardHeaders: true,
  legacyHeaders: false,
  message: msg("Demasiados intentos de inicio de sesión. Espera un minuto."),
});

// Agente IA: protege el consumo de tokens (costo del cliente) contra abuso/spam.
export const agenteLimiter = rateLimit({
  windowMs: 60_000,
  max: n(process.env.RATE_LIMIT_AGENTE, IS_PROD ? 20 : 200),
  standardHeaders: true,
  legacyHeaders: false,
  message: msg(
    "Has alcanzado el límite de consultas al Agente IA. Espera un momento.",
  ),
});

/**
 * API interna (FC-C2): un solo llamante, cuota conservadora.
 *
 * ── Por qué se limita algo que ya exige credencial ───────────────────────────
 *
 * Porque la credencial dice QUIÉN llama, no CUÁNTO. Un fallo al otro lado —un
 * bucle en un handler de AsistenteIA, un reintento sin freno— convertiría una
 * integración en una denegación de servicio contra la base del piloto, y la
 * credencial no lo vería venir.
 *
 * ── Por qué se cuenta por IP, y qué NO significa eso ─────────────────────────
 *
 * `express-rate-limit` agrupa por IP, y aquí la IP es la del único llamante
 * autorizado. Es una CUOTA, no una identidad: la autorización la decide la
 * credencial de servicio y, después, el permiso exacto. La IP no concede nada
 * ni exime de nada.
 *
 * No se lee `X-Forwarded-For`: el proyecto no configura `trust proxy`, así que
 * Express usa la IP del socket. Confiar en esa cabecera sin un proxy que la
 * reescriba permitiría a cualquiera cambiar de cubeta escribiéndola.
 *
 * ── Lo que este límite NO es ─────────────────────────────────────────────────
 *
 * No es distribuido: vive en la memoria de este proceso. Con una sola instancia
 * del Agente —que es el caso hoy— basta; con varias, cada una tendría su propia
 * cuenta y el límite efectivo se multiplicaría. Está anotado en
 * docs/FC-C2-api-interna.md para que el día que se escale no se descubra tarde.
 */
export const internoLimiter = rateLimit({
  windowMs: 60_000,
  max: n(process.env.RATE_LIMIT_INTERNO, IS_PROD ? 60 : 600),
  standardHeaders: true,
  legacyHeaders: false,
  message: msg("Demasiadas peticiones internas. Espera un momento."),
});
