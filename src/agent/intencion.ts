/**
 * Qué herramienta pide una frase, cuando la frase no deja lugar a dudas.
 *
 * ── Por qué esto existe ──────────────────────────────────────────────────────
 *
 * qwen2.5:1.5b elige mal las herramientas más a menudo de lo que sería
 * aceptable. En la primera prueba contra el modelo real, a "simula los
 * traslados de hoy" respondió pidiendo el SKU de un producto: había elegido
 * `consultar_stock`. Eso no es un fallo de prompt que se arregle insistiendo;
 * es lo que da un modelo de mil quinientos millones de parámetros.
 *
 * Cuando la frase es inequívoca, adivinarla con un modelo es la peor forma de
 * resolverla: cuesta una inferencia entera —veinte segundos en esta máquina— y
 * acierta menos que una expresión regular de cinco líneas.
 *
 * ── Y el efecto secundario, que era el problema más gordo ────────────────────
 *
 * Un turno normal costaba DOS inferencias: una para que el modelo dijera qué
 * herramienta usar y otra para redactar la respuesta con los datos. Cuarenta y
 * seis segundos, por encima del presupuesto. Resolviendo la primera aquí, el
 * turno baja a una sola: el modelo se dedica a lo que sabe hacer, que es
 * explicar en español unos datos que ya tiene delante.
 *
 * ── Qué NO hace ──────────────────────────────────────────────────────────────
 *
 * No intenta cubrirlo todo. Si la frase es ambigua —"¿qué pasa con el producto
 * X?"— devuelve `null` y el modelo decide, que es para lo que está. Esto
 * atiende los casos frecuentes y claros, no sustituye al modelo.
 */

/** Normaliza para comparar sin acentos ni mayúsculas. */
const normalizar = (t: string) =>
  t
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");

export interface Intencion {
  herramienta: string;
  argumentos: Record<string, unknown>;
}

/**
 * Reglas, de la más específica a la más general.
 *
 * El orden importa mucho: "simula la reposición" contiene "reposicion", pero
 * también podría casar con una regla de traslados mal escrita. Lo más concreto
 * va primero.
 */
const REGLAS: { patron: RegExp; herramienta: string }[] = [
  // Simulaciones: son las peticiones más claras y las más caras de equivocar.
  { patron: /\bsimul\w*\b[^.?!]*\b(reposicion|compra|compras|orden|ordenes|pedido)/,
    herramienta: "simular_reposicion" },
  { patron: /\bsimul\w*\b[^.?!]*\b(traslado|traslados|movimiento|movimientos)/,
    herramienta: "simular_traslados" },
  // "simula" a secas, sin decir qué: traslados es lo que se simula por defecto.
  { patron: /\bsimul\w*\b/, herramienta: "simular_traslados" },

  // Pendientes de aprobación.
  { patron: /\b(pendiente|pendientes|esperan?|esperando|cola)\b[^.?!]*\b(aprobacion|aprobar|firma)/,
    herramienta: "listar_pendientes_aprobacion" },
  { patron: /\b(que|cuales|cuantos)\b[^.?!]*\baprobacion\b/,
    herramienta: "listar_pendientes_aprobacion" },

  // Auditoría.
  { patron: /\b(auditoria|auditorias|corridas?|ejecuciones|historial de ejecuc\w*)\b/,
    herramienta: "consultar_auditoria" },

  // Recomendaciones y prioridades del día.
  { patron: /\b(recomendacion|recomendaciones|recomiendas?|que hago|que debo hacer|que debo priorizar|prioriz\w*|acciones)\b/,
    herramienta: "consultar_recomendaciones" },

  // Alertas.
  { patron: /\b(alerta|alertas|problemas?|urgente|critico|criticos)\b/,
    herramienta: "consultar_alertas" },

  // Resumen general de inventario.
  { patron: /\b(resumen|como esta|estado general|panorama)\b[^.?!]*\b(inventario|stock|almacen)/,
    herramienta: "consultar_resumen_inventario" },
];

/**
 * Devuelve la herramienta que la frase pide, o `null` si no está claro.
 *
 * Solo se resuelven aquí las herramientas que no necesitan argumentos. Las que
 * sí los necesitan —buscar un producto, consultar su stock— siguen pasando por
 * el modelo, porque extraer "el martillo de bola de 16 onzas" de una frase es
 * exactamente lo que un modelo hace mejor que una expresión regular.
 */
export function intencionDe(mensaje: string): Intencion | null {
  const t = normalizar(mensaje);
  for (const regla of REGLAS) {
    if (regla.patron.test(t)) {
      return { herramienta: regla.herramienta, argumentos: {} };
    }
  }
  return null;
}
