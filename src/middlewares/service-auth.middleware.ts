import { createHash, timingSafeEqual } from "node:crypto";
import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/errors";

/**
 * La credencial de servicio de la API interna.
 *
 * ── Por qué un secreto propio y no uno de los que ya hay ─────────────────────
 *
 * Porque una credencial compartida convierte una filtración en dos fronteras
 * caídas. `AI_SERVICE_SECRET` protege Plataforma → AsistenteIA; `JWT_SECRET`
 * firma las sesiones humanas; `MOTOR_REGLAS_TOKEN` sale hacia otro servicio. Cada
 * una responde por una cosa, y esta responde por AsistenteIA → Agente.
 *
 * ── Por qué el secreto NO sale de este módulo ────────────────────────────────
 *
 * No se exporta, no se devuelve y no se registra. Lo único que sale de aquí es
 * un booleano. Es la misma decisión que Plataforma documentó para su credencial
 * de servicio: lo que no se puede leer no se puede registrar por accidente.
 *
 * ── Por qué se lee en cada petición y no al arrancar ─────────────────────────
 *
 * Para que rotar el secreto no exija reiniciar el proceso, y —igual de
 * importante— para que las pruebas puedan fijar el suyo sin necesitar el real.
 * El coste es una lectura de `process.env`, que es un acceso a un objeto.
 */

const VARIABLE = "INVENTARIO_SERVICE_SECRET";

/** El secreto configurado, o `null`. No se exporta. */
function secreto(): string | null {
  const v = process.env[VARIABLE];
  if (typeof v !== "string") return null;
  const limpio = v.trim();
  return limpio.length > 0 ? limpio : null;
}

/**
 * ¿Hay credencial configurada?
 *
 * Devuelve un booleano, nunca el valor. Sirve para que el arranque pueda avisar
 * —y para que una prueba compruebe el fallo cerrado— sin que nadie tenga que
 * tocar el secreto.
 */
export function credencialConfigurada(): boolean {
  return secreto() !== null;
}

/** Longitud mínima exigida. Un secreto corto es un secreto adivinable. */
export const LONGITUD_MINIMA = 32;

/**
 * ¿La credencial configurada es lo bastante larga?
 *
 * Se comprueba la longitud, no el contenido: un valor de veinte caracteres
 * puede parecer aleatorio y no serlo, pero uno de menos de treinta y dos no
 * puede ser suficiente ni aunque lo fuera.
 */
export function credencialSuficiente(): boolean {
  const s = secreto();
  return s !== null && s.length >= LONGITUD_MINIMA;
}

/**
 * Compara dos secretos en tiempo constante.
 *
 * ── Por qué se comparan DIGESTS y no las cadenas ─────────────────────────────
 *
 * `timingSafeEqual` exige que los dos búferes midan lo mismo y lanza si no.
 * Comparar las cadenas directamente obligaría a mirar la longitud antes, y esa
 * comprobación previa filtra por sí sola cuánto mide el secreto.
 *
 * Con SHA-256 los dos lados miden siempre 32 bytes, así que la longitud de lo
 * recibido no influye en el tiempo de respuesta. Es el mismo razonamiento que
 * Plataforma dejó escrito para su gate de servicio.
 */
function igualEnTiempoConstante(recibido: string, esperado: string): boolean {
  const a = createHash("sha256").update(recibido, "utf8").digest();
  const b = createHash("sha256").update(esperado, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Exige la cabecera `X-Servicio-Auth` con la credencial correcta.
 *
 * ── Un solo 401 para todos los casos ─────────────────────────────────────────
 *
 * Cabecera ausente, vacía, incorrecta o credencial sin configurar dan
 * exactamente la misma respuesta. Distinguir "no la mandaste" de "la mandaste
 * mal" le dice a quien prueba a ciegas si va por buen camino; y distinguir "el
 * servidor no tiene credencial" le dice que hay una ventana abierta.
 *
 * ── Falla cerrado si no hay credencial configurada ───────────────────────────
 *
 * No se genera una por defecto ni se deja pasar. Un servidor sin credencial
 * responde 401 a todo el mundo, que es lo correcto: la alternativa —aceptar
 * cualquier cosa mientras no se configure— es una puerta abierta que nadie ve
 * hasta que alguien entra por ella.
 */
export const requireServicio = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  // Mismo error para todo. No se registra la cabecera recibida en ningún caso:
  // un log con credenciales fallidas es un log con credenciales.
  const denegar = () => next(new AppError(401, "No autorizado"));

  const esperado = secreto();
  if (esperado === null) return denegar();

  const cabecera = req.headers["x-servicio-auth"];
  const recibido = typeof cabecera === "string" ? cabecera.trim() : "";
  if (!recibido) return denegar();

  if (!igualEnTiempoConstante(recibido, esperado)) return denegar();

  next();
};
