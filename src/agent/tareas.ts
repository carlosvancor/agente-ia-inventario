import { randomUUID } from "node:crypto";
import { PRESUPUESTO } from "./config";

/**
 * Trabajos que tardan más de lo que se puede esperar en una petición HTTP.
 *
 * ── Qué problema resuelve ────────────────────────────────────────────────────
 *
 * Una consulta que necesitaba el modelo podía acabar en 504 a los setenta y
 * cinco segundos. Eso era lo peor de los dos mundos: el usuario se quedaba sin
 * respuesta Y el equipo había gastado un minuto largo de CPU generándola.
 *
 * Ahora, si a los doce segundos sigue trabajando, se devuelve un identificador
 * y **la inferencia continúa**. El usuario sabe qué pasa, puede recoger el
 * resultado cuando esté, y puede cancelarlo si ya no le interesa —lo que
 * además libera la CPU para otra cosa—.
 *
 * ── Por qué en memoria y no en PostgreSQL ────────────────────────────────────
 *
 * Porque una respuesta guardada es un dato que hay que proteger, decidir
 * cuánto dura y quién lo lee. Nada de eso está autorizado. Al reiniciar el
 * proceso las tareas desaparecen, que es lo conservador: un resultado perdido
 * se vuelve a pedir; uno guardado sin querer no se desguarda.
 *
 * ── Por qué cada tarea tiene dueño ───────────────────────────────────────────
 *
 * Sin dueño, cualquiera con un identificador leería la respuesta de otro. Y
 * como el identificador va en una URL, acabaría en historiales y registros. La
 * tarea se ata al correo de la sesión que la creó, y a quien no sea su dueño se
 * le responde 404 —no 403—: un 403 confirmaría que la tarea existe.
 */

export type EstadoTarea =
  | "PREPARANDO"
  | "PROCESANDO"
  | "COMPLETADA"
  | "FALLIDA"
  | "CANCELADA";

/** Por dónde se resolvió un turno. Sirve para medir, no para mostrar. */
export type RutaDecision =
  | "FILTRO"
  | "PLANTILLA"
  | "MODELO"
  | "ASINCRONO"
  | "CANCELADO"
  | "ERROR";

export interface Tarea {
  id: string;
  /** Correo de la sesión que la creó. Solo esa persona la ve. */
  duenio: string;
  estado: EstadoTarea;
  creada: number;
  terminada?: number;
  /** Solo la respuesta final ya saneada. Nunca el prompt ni los datos brutos. */
  respuesta?: string;
  skills?: string[];
  error?: string;
  sesionId?: string;
  /** Para abortar la inferencia si se cancela. */
  abortar?: AbortController;
}

const tareas = new Map<string, Tarea>();

/** Descarta lo que ya venció. */
function limpiar(): void {
  const corte = Date.now() - PRESUPUESTO.ttlTareaMs;
  for (const [id, t] of tareas) {
    const referencia = t.terminada ?? t.creada;
    if (referencia < corte) tareas.delete(id);
  }
}

/** Crea una tarea a nombre de quien pregunta. */
export function crearTarea(duenio: string, sesionId: string): Tarea {
  limpiar();

  // Si el mapa está lleno, cae la más antigua ya terminada; si no hay ninguna
  // terminada, la más antigua a secas. Sin esto, el proceso acumularía
  // respuestas hasta quedarse sin memoria.
  if (tareas.size >= PRESUPUESTO.maxTareas) {
    let candidata: [string, number] | null = null;
    for (const [k, t] of tareas) {
      const peso = (t.terminada ?? t.creada) - (t.terminada ? 0 : 1e12);
      if (!candidata || peso < candidata[1]) candidata = [k, peso];
    }
    if (candidata) tareas.delete(candidata[0]);
  }

  const tarea: Tarea = {
    id: randomUUID(),
    duenio,
    estado: "PREPARANDO",
    creada: Date.now(),
    sesionId,
    abortar: new AbortController(),
  };
  tareas.set(tarea.id, tarea);
  return tarea;
}

/**
 * Busca una tarea comprobando que sea de quien pregunta.
 *
 * Devuelve `null` tanto si no existe como si es de otro: distinguirlas
 * permitiría averiguar qué identificadores están vivos.
 */
export function tareaDe(id: string, duenio: string): Tarea | null {
  limpiar();
  const t = tareas.get(id);
  return t && t.duenio === duenio ? t : null;
}

/** Marca que el trabajo empezó de verdad. */
export function marcarProcesando(id: string): void {
  const t = tareas.get(id);
  if (t && t.estado === "PREPARANDO") t.estado = "PROCESANDO";
}

/** Guarda el resultado. No hace nada si la tarea ya se canceló. */
export function completar(id: string, respuesta: string, skills: string[]): void {
  const t = tareas.get(id);
  // Una tarea cancelada no se completa: el usuario dijo que ya no le
  // interesaba, y sobrescribirlo con un resultado tardío sería ignorarle.
  if (!t || t.estado === "CANCELADA") return;
  t.estado = "COMPLETADA";
  t.respuesta = respuesta;
  t.skills = skills;
  t.terminada = Date.now();
}

/** Guarda el fallo, con un mensaje que se le pueda enseñar a cualquiera. */
export function fallar(id: string, error: string): void {
  const t = tareas.get(id);
  if (!t || t.estado === "CANCELADA") return;
  t.estado = "FALLIDA";
  t.error = error;
  t.terminada = Date.now();
}

/**
 * Cancela una tarea. Idempotente.
 *
 * Si estaba en marcha, aborta la petición al modelo: eso libera la CPU de
 * verdad, que es el motivo por el que existe la cancelación en un equipo como
 * este. Si ya había terminado, no se toca: cancelar algo hecho no lo deshace.
 */
export function cancelar(id: string, duenio: string): EstadoTarea | null {
  const t = tareaDe(id, duenio);
  if (!t) return null;
  if (t.estado === "COMPLETADA" || t.estado === "FALLIDA") return t.estado;

  t.estado = "CANCELADA";
  t.terminada = Date.now();
  t.abortar?.abort();
  return "CANCELADA";
}

/** Si la tarea sigue viva. El turno lo consulta antes de cada paso caro. */
export const sigueViva = (id: string): boolean => {
  const t = tareas.get(id);
  return !!t && (t.estado === "PREPARANDO" || t.estado === "PROCESANDO");
};

/** Lo que se le enseña a quien pregunta por su tarea. Sin campos internos. */
export function vistaDe(t: Tarea) {
  return {
    tareaId: t.id,
    estado: t.estado,
    ...(t.respuesta !== undefined ? { respuesta: t.respuesta } : {}),
    ...(t.skills !== undefined ? { skills: t.skills } : {}),
    ...(t.error !== undefined ? { error: t.error } : {}),
    ...(t.sesionId !== undefined ? { sesionId: t.sesionId } : {}),
    ...(t.terminada !== undefined
      ? { duracionSegundos: Math.round((t.terminada - t.creada) / 100) / 10 }
      : {}),
  };
}

/** Cuántas tareas hay en memoria. Para pruebas y diagnóstico. */
export const tareasVivas = (): number => tareas.size;

/** Vacía el mapa. Solo para pruebas. */
export const olvidarTareas = (): void => tareas.clear();
