/**
 * Quién lanza una operación de negocio.
 *
 * ── Por qué es un tipo y no dos strings sueltos ──────────────────────────────
 *
 * Hasta ahora los ejecutores recibían `auditor: { actorEmail, actorId? }`, y
 * quien llamara podía escribir ahí lo que quisiera. Eso está bien para una
 * corrida interna del propio sistema, pero deja de estarlo en cuanto la orden
 * llega por HTTP: el registro de auditoría es la constancia de quién autorizó
 * mover mercancía, y si esa identidad la aporta el cliente, el registro
 * documenta lo que el cliente diga.
 *
 * `ActorAutenticado` solo se puede construir desde una sesión verificada. No es
 * una convención ni un comentario: es un tipo distinto, y la única función que
 * lo produce parte de `req.user`, que a su vez solo existe si `requireAuth`
 * validó la firma del token.
 */

/** Identidad verificada de quien lanza una operación. */
export interface ActorAutenticado {
  /**
   * La cuenta, si todavía existe.
   *
   * Nulo cuando el token es válido pero la cuenta se dio de baja después. Ese
   * caso no puede tumbar la operación —sería quedarse sin registrar
   * precisamente lo que más falta hace documentar—, así que el vínculo se
   * pierde y la identidad legible se conserva.
   */
  id: number | null;
  /** Snapshot de identidad. Sobrevive al borrado de la cuenta. */
  email: string;
  rol: string;
}

/**
 * Claves que un cliente no puede enviar.
 *
 * Son las dos cosas que este bloque saca de la superficie HTTP: quién dice ser
 * y con qué topes quiere correr. Todas se rechazan, vengan en el cuerpo o en la
 * query.
 */
export const CLAVES_PROHIBIDAS = [
  // Identidad: la pone la sesión.
  "actor",
  "actorId",
  "actorEmail",
  "auditor",
  "usuarioId",
  // Política de límites: la pone el servidor.
  "limites",
  "limite",
  "maxTrasladosPorCorrida",
  "maxOrdenesPorCorrida",
  "maxValorTotalMovido",
  "maxValorPorTraslado",
  // Umbrales de detección y modo: los decide la ruta, no el cuerpo.
  "umbrales",
  "modoSimulacion",
  "modoRealForzado",
] as const;

/**
 * Rechaza la petición si intenta suplantar identidad o aflojar los topes.
 *
 * ── Por qué se rechaza en vez de ignorarse ───────────────────────────────────
 *
 * Ignorar en silencio es peor que rechazar. Quien manda `maxValorPorTraslado:
 * 999999999` y recibe un 200 se queda creyendo que su tope se aplicó, y actuará
 * en consecuencia. Un 400 que nombra la clave concreta es la única respuesta
 * que no engaña, y además convierte un intento de saltarse el control en un
 * error visible en vez de en un silencio.
 *
 * Devuelve el nombre de la primera clave prohibida, o `null` si no hay ninguna.
 */
export function claveProhibida(
  ...fuentes: (Record<string, unknown> | undefined | null)[]
): string | null {
  for (const fuente of fuentes) {
    if (!fuente || typeof fuente !== "object") continue;
    for (const clave of CLAVES_PROHIBIDAS) {
      if (Object.prototype.hasOwnProperty.call(fuente, clave)) return clave;
    }
  }
  return null;
}
