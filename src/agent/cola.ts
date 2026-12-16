import { AppError } from "../utils/errors";
import { PRESUPUESTO } from "./config";

/**
 * Una inferencia a la vez.
 *
 * ── Por qué una y no dos ─────────────────────────────────────────────────────
 *
 * El modelo corre en CPU en una máquina que ya sostiene PostgreSQL, Node y
 * Docker. Dos inferencias simultáneas no van al doble: compiten por los mismos
 * núcleos, las dos tardan más del doble y el equipo se queda inutilizable
 * mientras tanto. Serializar es más rápido en total y deja la máquina usable.
 *
 * ── Por qué se espera en vez de rechazar ─────────────────────────────────────
 *
 * Rechazar con "ocupado" obligaría a quien pregunta a reintentar a ciegas.
 * Esperar en cola con un tope de espera es más honesto: o te toca, o te dicen
 * que hay demasiada cola. Lo que no se hace nunca es acumular una cola infinita.
 */

/** Cuántos pueden esperar antes de que se rechace de plano. */
const MAX_EN_ESPERA = 3;

let ocupado = false;
const esperando: (() => void)[] = [];

export class ColaLlenaError extends AppError {
  constructor() {
    super(503, "El agente está atendiendo otra consulta. Inténtalo en unos segundos.");
    this.name = "ColaLlenaError";
  }
}

/**
 * Ejecuta la tarea cuando le toque, con tope de tiempo.
 *
 * El `finally` libera el turno pase lo que pase: si una inferencia falla o
 * expira y no se liberara, el agente quedaría bloqueado para siempre y solo un
 * reinicio lo arreglaría.
 */
export async function enCola<T>(tarea: () => Promise<T>): Promise<T> {
  if (ocupado) {
    if (esperando.length >= MAX_EN_ESPERA) throw new ColaLlenaError();
    await new Promise<void>((listo) => esperando.push(listo));
  }
  ocupado = true;

  try {
    return await Promise.race([
      tarea(),
      new Promise<never>((_, fallar) =>
        setTimeout(
          // AppError y no Error a secas: un Error genérico sale por el manejador
          // como "Error interno del servidor" con un 500, y quien pregunta se
          // queda sin saber que lo único que pasó es que tardó demasiado. Lo
          // encontró la primera prueba contra el modelo real.
          () =>
            fallar(
              new AppError(
                504,
                "La respuesta tardó demasiado. Si era la primera consulta, el modelo " +
                  "estaba arrancando: inténtalo otra vez y debería ir mucho más rápido.",
              ),
            ),
          PRESUPUESTO.timeoutTurnoMs,
        ),
      ),
    ]);
  } finally {
    ocupado = false;
    const siguiente = esperando.shift();
    if (siguiente) siguiente();
  }
}

/** Estado de la cola, para diagnóstico y pruebas. */
export const estadoCola = () => ({ ocupado, esperando: esperando.length });
