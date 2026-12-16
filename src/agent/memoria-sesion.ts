import { randomUUID } from "node:crypto";
import { PRESUPUESTO } from "./config";

/**
 * Memoria corta de conversación, en el proceso y nada más.
 *
 * ── Por qué en memoria y no en la base ───────────────────────────────────────
 *
 * Porque un historial de chat guardado es un dato nuevo que proteger: puede
 * contener nombres de producto, cifras de negocio y lo que el usuario haya
 * escrito sin pensar. Guardarlo exigiría decidir cuánto dura, quién lo lee y
 * cómo se borra, y nada de eso está autorizado todavía. Al reiniciar el
 * proceso, la conversación desaparece: es la opción conservadora.
 *
 * ── Por qué cinco mensajes ───────────────────────────────────────────────────
 *
 * El contexto son 2.048 tokens y hay que repartirlos entre el prompt de
 * sistema, los datos de las herramientas y la respuesta. Cinco intercambios
 * caben; diez empujan fuera justamente los datos que hacen falta para
 * contestar. Lo anterior no se tira: se resume.
 */

export interface Mensaje {
  rol: "user" | "assistant";
  texto: string;
}

interface Sesion {
  id: string;
  mensajes: Mensaje[];
  resumen: string;
  ultimoUso: number;
}

const sesiones = new Map<string, Sesion>();

/** Descarta lo que lleve demasiado tiempo parado. */
function limpiarViejas(): void {
  const corte = Date.now() - PRESUPUESTO.sesionMs;
  for (const [id, s] of sesiones) {
    if (s.ultimoUso < corte) sesiones.delete(id);
  }
}

/**
 * Recupera o crea una sesión.
 *
 * El id lo genera el servidor con `randomUUID`, nunca el cliente: un id
 * elegido por quien llama permitiría leer la conversación de otro sin más que
 * adivinar un número.
 */
export function obtenerSesion(id?: string): Sesion {
  limpiarViejas();

  if (id) {
    const existente = sesiones.get(id);
    if (existente) {
      existente.ultimoUso = Date.now();
      return existente;
    }
  }

  // Si el mapa está lleno, cae la más antigua. Sin esto, una sesión por
  // pregunta acabaría comiéndose la memoria del proceso.
  if (sesiones.size >= PRESUPUESTO.maxSesiones) {
    let masVieja: [string, number] | null = null;
    for (const [k, s] of sesiones) {
      if (!masVieja || s.ultimoUso < masVieja[1]) masVieja = [k, s.ultimoUso];
    }
    if (masVieja) sesiones.delete(masVieja[0]);
  }

  const nueva: Sesion = {
    id: randomUUID(),
    mensajes: [],
    resumen: "",
    ultimoUso: Date.now(),
  };
  sesiones.set(nueva.id, nueva);
  return nueva;
}

/**
 * Añade un intercambio y resume lo que ya no cabe.
 *
 * El resumen es una concatenación recortada, no una segunda llamada al modelo:
 * resumir con IA costaría otra inferencia por turno, que en esta máquina es
 * justo lo que no sobra.
 */
export function recordar(sesion: Sesion, pregunta: string, respuesta: string): void {
  sesion.mensajes.push({ rol: "user", texto: pregunta });
  sesion.mensajes.push({ rol: "assistant", texto: respuesta });
  sesion.ultimoUso = Date.now();

  const sobran = sesion.mensajes.length - PRESUPUESTO.maxMensajes;
  if (sobran > 0) {
    const viejos = sesion.mensajes.splice(0, sobran);
    const añadido = viejos
      .map((m) => `${m.rol === "user" ? "P" : "R"}: ${m.texto}`)
      .join(" · ");
    sesion.resumen = (sesion.resumen ? `${sesion.resumen} · ` : "") + añadido;
    if (sesion.resumen.length > PRESUPUESTO.maxResumen) {
      // Se conserva la cola: lo reciente explica mejor la conversación actual
      // que lo que se dijo al principio.
      sesion.resumen = "…" + sesion.resumen.slice(-PRESUPUESTO.maxResumen);
    }
  }
}

/** Borra una sesión. Devuelve si existía. */
export const cerrarSesion = (id: string): boolean => sesiones.delete(id);

/** Cuántas sesiones vivas hay. Para las pruebas y el diagnóstico. */
export const sesionesVivas = (): number => sesiones.size;

/** Vacía el mapa. Solo para pruebas. */
export const olvidarTodo = (): void => sesiones.clear();

export type { Sesion };
