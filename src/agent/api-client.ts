import { AsyncLocalStorage } from "node:async_hooks";
import { signToken } from "../utils/auth";
import { PRESUPUESTO } from "./config";

/**
 * El único camino del agente hacia los datos.
 *
 * ── Por qué HTTP y no Prisma, teniendo Prisma al lado ────────────────────────
 *
 * Porque llamar a los servicios directamente saltaría el middleware, y el
 * middleware es donde vive la restricción del rol AGENTE. Un agente que
 * importara `ejecutarTrasladosAutomaticos` tendría acceso completo a la
 * ejecución por muy bien que se le pidiera que no la usara.
 *
 * Pasar por HTTP significa que el agente está sujeto exactamente a los mismos
 * 401 y 403 que cualquier otro cliente. Cuesta una vuelta por localhost —unos
 * pocos milisegundos— y a cambio la seguridad no depende de la disciplina de
 * quien escriba la próxima herramienta.
 *
 * ── El token: rol del agente, identidad de la persona ────────────────────────
 *
 * Se firma en memoria con el rol AGENTE —lo que mantiene los 403 de ejecución y
 * aprobación— pero con el `userId` y el correo de LA PERSONA que preguntó.
 *
 * Antes llevaba también la identidad del agente (`agente@inventario.local`), y
 * eso rompía la trazabilidad justo donde más importa: una simulación pedida por
 * alguien quedaba en `AuditoriaEjecucion` a nombre de una cuenta técnica, así
 * que el registro decía QUÉ se simuló pero no QUIÉN lo pidió. Separar las dos
 * cosas —el rol manda sobre lo que se puede hacer, la identidad sobre quién
 * responde por ello— arregla la atribución sin tocar ni un permiso.
 *
 * El token dura poco y no sale de este proceso: no se escribe en disco, no se
 * registra, no se devuelve al navegador y no aparece en ninguna respuesta.
 */

/** Dónde escucha la propia API. Localhost siempre. */
const PUERTO = process.env.PORT ?? "3000";
const RAIZ = `http://127.0.0.1:${PUERTO}/api`;

/**
 * Correo de la cuenta técnica del agente.
 *
 * Ya NO se usa para firmar: la identidad del token es la de la persona. Se
 * conserva exportado porque sigue siendo el nombre de la cuenta interna y las
 * pruebas lo usan para comprobar que NO aparece en la auditoría.
 */
export const CORREO_AGENTE =
  process.env.AGENTE_EMAIL ?? "agente@inventario.local";

/** Cuánto vale un token antes de renovarlo. Corto a propósito. */
const VIDA_TOKEN_MS = 10 * 60_000;

/**
 * La persona autenticada que está detrás del turno en curso.
 *
 * Sale de `req.user`, es decir de un token que `requireAuth` ya verificó. No se
 * puede construir desde el cuerpo de la petición ni desde una cabecera: el
 * controlador la toma de la sesión y la deposita aquí.
 */
export interface IdentidadHumana {
  userId: number;
  email: string;
  sucursalId: number | null;
  /**
   * La organizacion de quien pregunta.
   *
   * Viaja firmada en el token que este cliente emite, igual que el resto de la
   * identidad. Sin ella, `requireAuth` responde 401 a las propias herramientas
   * del agente: el agente esta sujeto a la misma frontera que cualquier otro
   * cliente, que es justo el motivo de que hable HTTP y no Prisma.
   */
  organizationId: string;
}

/**
 * Por qué AsyncLocalStorage y no un parámetro más.
 *
 * La alternativa era pasar el actor por `Herramienta.ejecutar(args)`, y eso
 * obliga a cambiar la firma de las diez herramientas del catálogo y de las que
 * vengan. Cada una tendría que acordarse de reenviarlo, y la que se olvidara
 * volvería a firmar sin identidad — un fallo silencioso que solo se ve al leer
 * una fila de auditoría meses después.
 *
 * Con el almacén, la identidad se establece UNA vez por turno y la lee solo
 * quien firma el token. Una herramienta nueva no puede olvidarse de propagarla
 * porque no la toca.
 */
const almacen = new AsyncLocalStorage<IdentidadHumana>();

/**
 * Ejecuta `fn` atribuyendo todo lo que haga a esta persona.
 *
 * El contexto sobrevive a los `await`, así que cubre también el trabajo que
 * continúa después de que la petición HTTP haya respondido 202 y se haya
 * convertido en tarea de fondo.
 */
export function conIdentidad<T>(
  humano: IdentidadHumana,
  fn: () => Promise<T>,
): Promise<T> {
  return almacen.run(humano, fn);
}

/** La identidad del turno en curso, o `null` fuera de uno. */
export function identidadActual(): IdentidadHumana | null {
  return almacen.getStore() ?? null;
}

/**
 * Caché de tokens, una entrada por persona y organización.
 *
 * Un único token en memoria —lo que había antes— era correcto mientras la
 * identidad fuese siempre la misma cuenta técnica. Con identidad por persona
 * dejaría de serlo de la peor manera: el primero en preguntar dejaría su token
 * cacheado y el siguiente operaría con la identidad del primero. La clave es el
 * clave combina organización y usuario, y las caducadas se retiran al pasar por aquí.
 */
const tokens = new Map<string, { valor: string; expira: number }>();

/** Firma —o reutiliza— el token del turno. Rol AGENTE, identidad humana. */
function token(humano: IdentidadHumana): string {
  const ahora = Date.now();

  for (const [clave, entrada] of tokens) {
    if (entrada.expira <= ahora) tokens.delete(clave);
  }

  // La clave incluye la organizacion, no solo el usuario: si una cuenta
  // cambiara de organizacion, un token cacheado por userId seguiria firmando
  // con la anterior hasta caducar.
  const clave = humano.organizationId + "::" + humano.userId;
  const vigente = tokens.get(clave);
  if (vigente && vigente.expira > ahora) return vigente.valor;

  const valor = signToken({
    userId: humano.userId,
    email: humano.email,
    // El rol NO es el de la persona. Aunque quien pregunte sea ADMIN, el agente
    // actúa con rol AGENTE: es lo que hace que las rutas de ejecución y
    // aprobación le respondan 403 aunque el modelo insista. Un ADMIN que quiera
    // ejecutar lo hace por la interfaz, con su propia sesión, no a través del
    // agente.
    rol: "AGENTE",
    sucursalId: humano.sucursalId,
    organizationId: humano.organizationId,
  });
  tokens.set(clave, { valor, expira: ahora + VIDA_TOKEN_MS });
  return valor;
}

/** Olvida los tokens cacheados. Se usa al cerrar sesión y en las pruebas. */
export function olvidarToken(): void {
  tokens.clear();
}

export interface RespuestaApi<T = unknown> {
  ok: boolean;
  status: number;
  datos: T | null;
  error?: string;
}

/**
 * Llama a la propia API con el token del agente.
 *
 * ── Por qué la ruta se compone aquí y no la elige quien llama libremente ─────
 *
 * `ruta` viene siempre de una herramienta del catálogo, nunca del modelo ni del
 * usuario. Aun así se comprueba que empiece por barra y no contenga esquema ni
 * host: si algún día una herramienta se escribiera mal, el agente no acabará
 * haciendo peticiones a un servidor ajeno con un token válido en la cabecera.
 */
export async function llamarApi<T = unknown>(
  ruta: string,
  opciones: { metodo?: "GET" | "POST"; query?: Record<string, string | number | undefined> } = {},
): Promise<RespuestaApi<T>> {
  if (!ruta.startsWith("/") || ruta.includes("://") || ruta.startsWith("//")) {
    return { ok: false, status: 0, datos: null, error: "ruta interna inválida" };
  }

  // ── Sin persona detrás, no se llama ────────────────────────────────────────
  //
  // Falla cerrado a propósito. La alternativa —firmar con la cuenta técnica
  // cuando no hay identidad— es exactamente el comportamiento que este bloque
  // retira, y volvería a colarse en cuanto alguien invocara una herramienta
  // fuera de un turno. Que no haya identidad es un error de programación, no un
  // caso de uso, y tiene que doler aquí y no en la fila de auditoría.
  const humano = almacen.getStore();
  if (!humano) {
    return {
      ok: false,
      status: 0,
      datos: null,
      error: "sin identidad de sesión: la consulta no se realizó",
    };
  }

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(opciones.query ?? {})) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const url = RAIZ + ruta + (params.toString() ? `?${params}` : "");

  const corte = AbortSignal.timeout(PRESUPUESTO.timeoutHerramientaMs);
  try {
    const r = await fetch(url, {
      method: opciones.metodo ?? "GET",
      headers: {
        Authorization: `Bearer ${token(humano)}`,
        "Content-Type": "application/json",
      },
      // Las rutas de simulación son POST sin cuerpo: los parámetros los pone el
      // servidor. Mandar un cuerpo sería justo lo que el Bloque 1E prohíbe.
      ...(opciones.metodo === "POST" ? { body: "{}" } : {}),
      signal: corte,
    });

    let datos: unknown = null;
    try {
      datos = await r.json();
    } catch {
      /* respuesta sin JSON */
    }

    if (!r.ok) {
      // El 403 se distingue porque significa algo concreto: el agente intentó
      // algo que no le corresponde, y eso hay que poder verlo en el registro.
      const detalle =
        typeof datos === "object" && datos !== null && "error" in datos
          ? String((datos as { error: unknown }).error)
          : `HTTP ${r.status}`;
      return { ok: false, status: r.status, datos: null, error: detalle };
    }

    return { ok: true, status: r.status, datos: datos as T };
  } catch (e) {
    const agotado = e instanceof Error && e.name === "TimeoutError";
    return {
      ok: false,
      status: 0,
      datos: null,
      error: agotado ? "la consulta tardó demasiado" : "no se pudo consultar el dato",
    };
  }
}
