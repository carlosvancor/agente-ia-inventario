/**
 * Presupuestos del Agente Inventario v1.
 *
 * ── Por qué estos números y no otros ─────────────────────────────────────────
 *
 * El agente corre en la misma máquina que PostgreSQL, Node y Docker, sobre un
 * A12-9720P con 16 GB y gráfica integrada. No hay GPU útil para inferencia: el
 * modelo va por CPU. Cada uno de estos topes existe para que preguntarle algo
 * al agente no deje el equipo inutilizable mientras responde.
 *
 * No son afinado de rendimiento. Son la diferencia entre una herramienta que se
 * usa y una que se evita porque bloquea el portátil.
 */

/**
 * Dónde vive el modelo. Local, sin salir de la máquina.
 *
 * Es el contenedor `inventario-llm` (llama.cpp), publicado SOLO en 127.0.0.1.
 * Habla el dialecto de OpenAI, que aquí es un formato de mensajes y nada más:
 * no hay servicio en la nube al otro lado ni clave que enviar.
 *
 * El backend corre en el host, no en un contenedor, así que la dirección es la
 * de bucle local. `http://llm:8080` no resolvería: ese nombre solo existe
 * dentro de la red de Docker.
 */
export const AI_PROVIDER = process.env.AI_PROVIDER ?? "local";
export const AI_BASE_URL = process.env.AI_BASE_URL ?? "http://127.0.0.1:8080/v1";

/**
 * El modelo, fijo y no configurable desde la petición.
 *
 * Se lee de entorno para poder cambiarlo en un despliegue, pero nunca del
 * cuerpo de una petición: quien pregunta no elige con qué se le responde.
 *
 * `inventario-local` es el alias con que el contenedor publica el GGUF cargado.
 */
export const AI_MODEL = process.env.AI_MODEL ?? "inventario-local";

export const PRESUPUESTO = Object.freeze({
  /** Contexto que se le manda al modelo. */
  contextoTokens: 2048,
  /**
   * Lo más largo que puede responder.
   *
   * ── Por qué 180 y no los 300 del presupuesto ─────────────────────────────
   *
   * 300 es el tope acordado, no un objetivo. Este equipo genera con
   * qwen2.5:1.5b a unos siete tokens por segundo, así que agotar los 300
   * costaría cuarenta y tres segundos SOLO de generación, y ahí es donde se
   * iban los turnos que expiraban —no en cargar el modelo, como supuse hasta
   * que lo medí—.
   *
   * Con 180 la respuesta cabe en unos veinticinco segundos y sigue siendo más
   * larga de lo que un asistente operativo necesita: el prompt ya pide unas
   * pocas frases. Si algún día corre en una máquina más rápida, subirlo hasta
   * 300 es cambiar este número.
   */
  salidaTokens: 180,
  // `keepAlive` se retiró al pasar de Ollama a llama.cpp. Aquel parámetro
  // decidía cuánto seguía el modelo en RAM tras responder; con llama.cpp el
  // modelo se carga UNA vez al arrancar el contenedor y se queda hasta que se
  // para. No hay nada que ajustar por petición, y enviarlo sería un campo que
  // el servidor ignora.
  /** Herramientas por turno. */
  maxHerramientas: 2,
  /** Simulaciones por turno. Son lo más caro que puede pedir. */
  maxSimulaciones: 1,
  /** Filas que devuelve cada herramienta. */
  maxFilas: 10,
  /** Mensajes recientes que se recuerdan. */
  maxMensajes: 5,
  /** Tamaño del resumen de lo anterior, en caracteres. */
  maxResumen: 3200,
  /** Lo que puede tardar una herramienta antes de darse por perdida. */
  timeoutHerramientaMs: 10_000,
  /**
   * Lo que puede tardar UNA inferencia.
   *
   * Es el tope acordado para el modelo generando texto.
   */
  // RECALIBRADO al pasar de qwen2.5:1.5b a Qwen3-4B (inventario-local).
  //
  // Los 45 s anteriores se fijaron sobre un modelo que generaba a ~7 tok/s.
  // Este genera a ~1,1 y lee el prompt a ~4,9: entre seis y siete veces más
  // lento. El prompt del agente son 1.679 tokens MEDIDOS —2.173 caracteres de
  // sistema más 3.332 del catálogo de nueve herramientas—, así que evaluarlo
  // en frío cuesta unos 345 s antes de generar un solo token.
  timeoutModeloMs: 420_000,
  /**
   * Lo que puede tardar el turno entero: consultar el dato y redactar.
   *
   * Mayor que el de una inferencia porque un turno puede encadenar dos, más la
   * llamada a la API.
   *
   * ── Por qué 150 s y no 75 s ────────────────────────────────────────────────
   *
   * Porque 75 s era exactamente la duración del caso peor, y un tope puesto
   * sobre la propia medición falla la mitad de las veces. Midiendo en ensayo el
   * mismo turno (`consultar_alertas` con el modelo descargado): 75,7 s la
   * primera vez —FALLIDA por un margen de setecientos milisegundos— y 74,9 s la
   * segunda, completada por poco. En caliente, 36,9 s. La herramienta aportaba
   * 35 ms: el resto es inferencia.
   *
   * Arrancar el modelo cuesta 6,4 s medidos, así que la diferencia entre frío y
   * caliente no es la carga sino la primera inferencia sobre un modelo recién
   * traído a memoria.
   *
   *
   * ── Por qué ahora 900 s y ya no 150 ────────────────────────────────────────
   *
   * Los 150 s valían para qwen2.5:1.5b. Con Qwen3-4B el turno no cabe: la
   * primera vuelta lleva el catálogo entero, y medido contra el motor real un
   * turno completo sale así en el caso peor, con la caché fría:
   *
   *   vuelta 1  prompt 1.679 tok a 4,9 tok/s .... ~345 s  + la llamada .. ~27 s
   *   vuelta 2  solo lo nuevo, resto cacheado ..... ~40 s  + redactar ... ~91 s
   *                                                        ------------------
   *                                                              ~503 s
   *
   * 900 s deja margen sobre esa medición en vez de ceñirse a ella, que es el
   * error que ya se cometió una vez con los 75 s.
   *
   * Alargarlo no le cuesta espera a nadie: el turno es una tarea, la petición
   * HTTP no se queda abierta, y quien no quiera seguir puede cancelar.
   */
  timeoutTurnoMs: 900_000,
  /** Cuánto vive una sesión sin actividad. */
  sesionMs: 30 * 60_000,
  /** Sesiones simultáneas en memoria. */
  maxSesiones: 50,
  /** Lo más largo que puede ser una pregunta. */
  maxMensajeChars: 500,

  /**
   * Cuánto se espera antes de contestar "estoy en ello".
   *
   * ── Por qué existe este umbral ─────────────────────────────────────────────
   *
   * Hasta ahora, una consulta que tardaba más de la cuenta acababa en un 504 y
   * el trabajo se tiraba a la basura: el usuario no tenía respuesta y el modelo
   * había gastado un minuto de CPU para nada.
   *
   * Con el umbral, si a los doce segundos la inferencia sigue, se devuelve un
   * 202 con un identificador y la inferencia CONTINÚA. El usuario sabe que se
   * está preparando y puede recoger el resultado, o cancelarlo.
   *
   * Doce y no tres: con el modelo caliente muchas respuestas caben en ese rato,
   * y una respuesta directa siempre es mejor experiencia que un identificador
   * que hay que ir a consultar.
   */
  umbralAsincronoMs: 12_000,

  /**
   * Lo que vive una tarea en memoria antes de desaparecer.
   *
   * Diez minutos: de sobra para recoger un resultado, y poco para que el
   * proceso acumule respuestas de conversaciones que ya nadie mira.
   */
  ttlTareaMs: 10 * 60_000,
  /** Tareas simultáneas en memoria. */
  maxTareas: 50,
});

/**
 * Cuántos tokens puede gastar el modelo según lo que se le pida.
 *
 * ── Por qué no siempre el máximo ───────────────────────────────────────────
 *
 * Este equipo genera a unos siete tokens por segundo. Cada token que se
 * autoriza es un séptimo de segundo de espera, así que dar 180 a una pregunta
 * que se responde en dos frases es regalar veinte segundos de reloj.
 *
 * El tope de 180 sigue siendo el techo absoluto; esto solo evita gastarlo
 * cuando no hace falta.
 */
export const SALIDA_POR_TIPO = Object.freeze({
  /** Una consulta directa: cuántas unidades, qué sede, cuántas corridas. */
  simple: 100,
  /** Explicar por qué el sistema propone algo. Necesita más aire. */
  explicacion: 140,
  /** Lo demás. Nunca por encima del tope acordado. */
  complejo: 180,
});

/**
 * Cuatro caracteres por token.
 *
 * Es una aproximación, no una cuenta. Para español con cifras y nombres de
 * producto se queda algo corta, y eso es lo que se quiere: si el presupuesto se
 * pasa de optimista, el modelo recibe más de lo que cabe y responde peor o
 * tarda más. Errar por debajo cuesta un poco de contexto; errar por arriba
 * cuesta la respuesta.
 */
export const CHARS_POR_TOKEN = 4;

/** Presupuesto de contexto expresado en caracteres. */
export const CONTEXTO_CHARS = PRESUPUESTO.contextoTokens * CHARS_POR_TOKEN;
