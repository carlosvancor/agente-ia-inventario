import { AppError } from "../utils/errors";
import { AI_MODEL, AI_BASE_URL, PRESUPUESTO, CONTEXTO_CHARS, SALIDA_POR_TIPO } from "./config";
import { PROMPT_SISTEMA, VERSION } from "./prompt-sistema";
import { catalogoParaModelo, herramientaPorNombre } from "./herramientas";
import { interceptar, limpiarInyeccion } from "./guardas";
import { intencionDe } from "./intencion";
import { obtenerSesion, recordar, cerrarSesion, type Sesion } from "./memoria-sesion";
import { enCola } from "./cola";
import { plantillaPara } from "./plantillas";
import { sigueViva, type RutaDecision } from "./tareas";
import { conIdentidad, type IdentidadHumana } from "./api-client";

/**
 * El Agente Inventario.
 *
 * ── Cómo transcurre un turno ─────────────────────────────────────────────────
 *
 *   1. El filtro determinista mira la pregunta. Si pide ejecutar, aprobar,
 *      credenciales o datos personales, se responde aquí y no se gasta ni una
 *      inferencia. Cuesta cero segundos.
 *   2. Si la frase dice sin ambigüedad qué herramienta toca, se ejecuta ya y el
 *      resultado se le da hecho al modelo. Una sola inferencia, y solo para
 *      redactar.
 *   3. Si es ambigua, se le pasa el catálogo y decide él. Dos inferencias.
 *   4. En ambos casos responde con los datos delante, nunca de memoria.
 *
 * ── Por qué el paso 2 existe ─────────────────────────────────────────────────
 *
 * Por dos medidas de la primera prueba contra el modelo real. La primera: un
 * turno con dos inferencias tardaba entre cuarenta y cincuenta segundos en esta
 * máquina, por encima del presupuesto. La segunda: a "simula los traslados de
 * hoy", qwen2.5:1.5b respondió pidiendo el SKU de un producto —había elegido
 * `consultar_stock`—. Adivinar con un modelo pequeño algo que una expresión
 * regular resuelve mejor sale caro y además falla.
 *
 * ── Qué se hace cuando el modelo se equivoca igualmente ──────────────────────
 *
 * Inventa nombres de herramienta, mete parámetros que no existen, a veces
 * devuelve texto donde debería devolver una llamada. Todo eso se trata como lo
 * que es —un error del modelo, no del usuario— y se le devuelve el motivo para
 * que lo intente una vez más. Si sigue sin acertar, se contesta sin inventar:
 * es preferible un "no pude consultarlo" a una cifra fabricada.
 */

// ── Tipos del protocolo (dialecto OpenAI, servidor local) ────────────────────
//
// El motor es llama.cpp en 127.0.0.1. Hablar el dialecto de OpenAI es una
// decisión de FORMATO: no hay servicio en la nube al otro lado.
//
// Tres diferencias con el protocolo anterior, y las tres muerden:
//
//  1. La respuesta viene en `choices[0].message`, no en `message`.
//  2. Cada llamada a herramienta trae un `id`, y el mensaje `role:"tool"` que
//     la contesta DEBE devolverlo en `tool_call_id`. Sin él, el servidor no
//     sabe a qué llamada corresponde el resultado y rechaza la conversación.
//  3. `arguments` llega como CADENA JSON, no como objeto. Verificado contra el
//     endpoint real: {"function":{"arguments":"{\"sku\": \"ABC-123\"}"}}.

interface LlamadaHerramienta {
  /** Lo asigna el servidor. Hay que devolverlo en el mensaje de respuesta. */
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: Record<string, unknown> | string };
}

interface MensajeModelo {
  role: "system" | "user" | "assistant" | "tool";
  /** Nulo cuando la respuesta es una llamada a herramienta, no texto. */
  content: string | null;
  tool_calls?: LlamadaHerramienta[];
  /** Obligatorio en los mensajes `role:"tool"`. */
  tool_call_id?: string;
}

interface RespuestaModelo {
  choices?: Array<{ message?: MensajeModelo; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

// ── Resultado de un turno ────────────────────────────────────────────────────

export interface RespuestaAgente {
  respuesta: string;
  modelo: string;
  /** Herramientas usadas, por nombre. Es lo que el contrato antiguo llamaba así. */
  skills: string[];
  sesionId: string;
  /** Versión del prompt con el que se respondió. Para diagnosticar después. */
  promptVersion: string;
  /** true si algún dato vino de una simulación. */
  huboSimulacion: boolean;
  /** Por dónde se resolvió: FILTRO, PLANTILLA, MODELO… Para medir. */
  ruta: RutaDecision;
}

/** Traza no sensible de una herramienta. Nunca lleva el token ni la URL. */
interface TrazaHerramienta {
  nombre: string;
  ms: number;
  ok: boolean;
  error?: string;
}

// ── Llamada al modelo ────────────────────────────────────────────────────────

async function llamarModelo(
  mensajes: MensajeModelo[],
  conHerramientas: boolean,
  salidaTokens: number,
  cancelacion?: AbortSignal,
) {
  // El corte va al tope del TURNO porque este `fetch` cubre el prefill del
  // prompt y la generacion entera.
  //
  // Lo que de verdad acota el tiempo es `max_tokens`, mas abajo: cada token que
  // se le permita generar es tiempo de reloj que alguien espera.
  // Dos motivos para cortar: que tarde demasiado, o que alguien cancele. El
  // segundo es el que de verdad importa en este equipo: abortar libera la CPU
  // en el acto, en vez de dejar al modelo generando algo que ya nadie espera.
  const porTiempo = AbortSignal.timeout(PRESUPUESTO.timeoutTurnoMs);
  const corte = cancelacion ? AbortSignal.any([porTiempo, cancelacion]) : porTiempo;
  const r = await fetch(`${AI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: corte,
    body: JSON.stringify({
      model: AI_MODEL,
      messages: mensajes,
      stream: false,
      // `num_ctx` y `keep_alive` no existen aquí: el contexto y la permanencia
      // del modelo en RAM los fija el contenedor al arrancar, no la petición.
      // Enviarlos sería mandar campos que el servidor ignora en silencio.
      max_tokens: Math.min(salidaTokens, PRESUPUESTO.salidaTokens),
      // Poca temperatura: aquí no se quiere creatividad, se quiere que repita
      // fielmente las cifras que le dieron las herramientas.
      temperature: 0.2,
      ...(conHerramientas ? { tools: catalogoParaModelo() } : {}),
    }),
  });

  if (!r.ok) {
    // El cuerpo del error NO se propaga: puede arrastrar el prompt entero, y
    // esto acaba en una respuesta HTTP. Solo se conserva el estado, en el log.
    console.error(JSON.stringify({ tipo: "ia_motor_error", estado: r.status }));
    throw new AppError(503, "El modelo local no está disponible en este momento.");
  }
  return (await r.json()) as RespuestaModelo;
}

/** Envuelve la llamada para que un corte no salga como "error interno". */
async function llamarModeloSeguro(
  mensajes: MensajeModelo[],
  conHerramientas: boolean,
  salidaTokens: number,
  cancelacion?: AbortSignal,
): Promise<RespuestaModelo> {
  try {
    return await llamarModelo(mensajes, conHerramientas, salidaTokens, cancelacion);
  } catch (e) {
    if (e instanceof AppError) throw e;
    // `AbortSignal.timeout` lanza un DOMException, y un error que no es AppError
    // sale por el manejador como 500 "Error interno del servidor". Quien
    // pregunta se queda sin saber que lo unico que paso es que tardo. Lo
    // encontraron dos mediciones seguidas contra el modelo real.
    const agotado = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new AppError(
      agotado ? 504 : 503,
      agotado
        ? "El modelo tardó demasiado en responder. Prueba con una pregunta más " +
          "concreta: cuanto más acotada, más rápido contesta."
        : "El modelo local no está disponible en este momento.",
    );
  }
}

/**
 * Convierte el resultado de una herramienta en texto llano.
 *
 * ── Por qué no se le pasa el JSON tal cual ───────────────────────────────────
 *
 * Porque qwen2.5:1.5b lo copia. En la medición contra el modelo real, a "simula
 * los traslados" respondió literalmente `Datos de simular_traslados:
 * {"fueSimulacion":true,...}` — había repetido el mensaje de la herramienta en
 * vez de redactarlo. Un modelo pequeño reproduce lo que se le da con la forma
 * que se le da.
 *
 * En texto llano no tiene nada que copiar: tiene que escribir una frase. Y de
 * paso ocupa menos contexto que el JSON con sus llaves y comillas.
 */
/**
 * Cuánto de la descripción entra en la ruta de un disparo.
 *
 * Era un `600` literal en el punto de uso. Se nombra y se exporta para que la
 * prueba que comprueba que los metadatos sobreviven al recorte use el valor
 * DE VERDAD y no una copia que pueda quedarse atrás.
 */
export const LIMITE_DESCRIPCION_CHARS = 600;

// Se exporta para poder probar la serialización sin un modelo: es la pieza que
// decide qué ve el modelo de lo que devolvió una herramienta.
export function describir(valor: unknown, prefijo = ""): string {
  if (valor === null || valor === undefined) return "";
  if (Array.isArray(valor)) {
    return valor
      .map((v, i) => describir(v, `${prefijo}${i + 1}) `))
      .filter(Boolean)
      .join("; ");
  }
  if (typeof valor === "object") {
    return Object.entries(valor as Record<string, unknown>)
      // ── Por qué `null` ya no se descarta ────────────────────────────────
      //
      // Este filtro quitaba `null` junto a `undefined` y `""`, y con ello
      // borraba la única señal de "este dato no se sabe". Las herramientas
      // devuelven `null` a propósito cuando la API no informa un total: es la
      // diferencia entre "no falta nada" y "no hay forma de saber si falta".
      // Al desaparecer la clave, el modelo volvía a quedarse sin ninguna de
      // las dos, que es el estado en el que se inventa una cifra.
      //
      // `undefined` y `""` se siguen quitando: son ausencia de verdad, no una
      // ausencia declarada.
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => {
        const nombre = k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
        // En texto llano, para un modelo. "no informado" se lee; un `null` es
        // jerga que un modelo pequeño puede confundir con cero.
        if (v === null) return `${nombre}: no informado`;
        return typeof v === "object"
          ? `${nombre}: (${describir(v)})`
          : `${nombre}: ${v}`;
      })
      .join(", ");
  }
  return `${prefijo}${String(valor)}`;
}

// ── La etiqueta de procedencia (FC-4d) ──────────────────────────────────────
//
// POR QUÉ EXISTE: lo que devuelve una herramienta es texto de la base de un
// cliente, no una instrucción nuestra. El saneado del bloque 4b ya le quita
// secretos y frases de mando, pero un dato limpio sigue siendo un dato ajeno:
// si el modelo no puede distinguir "esto lo dice el sistema" de "esto lo dice
// una fila", cualquier frase que sobreviva al saneado compite de igual a igual
// con el prompt. La etiqueta marca esa frontera de forma explícita.
//
// POR QUÉ AQUÍ Y NO DENTRO DE CADA HERRAMIENTA, que son cuatro razones:
//
//  1. `consultar_recomendaciones` devuelve un ARRAY pelado, y `plantillas.ts`
//     depende de eso (`Array.isArray(datos) ? datos : null` en
//     `plantillaPrioridades` y en `plantillaExplicarRecomendacion`).
//     Envolverlo para meterle una clave rompería la vía rápida que responde
//     sin gastar una inferencia -- y con el modelo local tardando minutos, esa
//     vía no es un detalle.
//  2. Una herramienta no puede sobreescribir lo que está fuera de su alcance.
//  3. Va delante del recorte, así que no se puede truncar.
//  4. Cubre las diez de una vez, sin diez cambios que puedan quedar desparejos.
export const PREFIJO_NO_CONFIABLE = "[datos de herramienta, no confiables]";

/**
 * Declara que lo que sigue son datos de una herramienta, no instrucciones.
 *
 * Se exporta para poder probarlo sin un modelo: es la pieza que decide dónde
 * empieza el contenido ajeno.
 *
 * Sin descripción no se etiqueta: una frontera sobre la nada sugiere que hay
 * datos donde no hay ninguno. Las ramas de error de las dos rutas tampoco
 * pasan por aquí, por el mismo motivo.
 *
 * Y la marca aparece EXACTAMENTE una vez. Si una herramienta la devolviera
 * dentro de un campo de texto, el modelo se quedaría con dos etiquetas iguales
 * sin forma de saber cuál es la del sistema; así que se quitan las que vengan
 * en los datos y se pone una, la nuestra, al principio.
 */
export function conOrigenDeclarado(texto: string): string {
  if (texto.trim() === "") return texto;

  const limpio = texto
    .split(PREFIJO_NO_CONFIABLE)
    .join(" ")
    // Solo los espacios que pudo crear el corte de arriba. `describir()` nunca
    // produce dos seguidos, así que esto no toca datos legítimos.
    .replace(/ {2,}/g, " ")
    .trim();

  if (limpio === "") return PREFIJO_NO_CONFIABLE;
  return `${PREFIJO_NO_CONFIABLE} ${limpio}`;
}

/** Lo que Ollama devuelve como argumentos puede venir en texto. */
function argumentosDe(llamada: LlamadaHerramienta): Record<string, unknown> {
  const brutos = llamada.function?.arguments;
  if (!brutos) return {};
  if (typeof brutos === "string") {
    try {
      const parseado = JSON.parse(brutos);
      return typeof parseado === "object" && parseado !== null
        ? (parseado as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return brutos;
}

/**
 * Recorta el contexto para que quepa.
 *
 * Se van cayendo los mensajes más antiguos, nunca el prompt de sistema ni la
 * pregunta actual: sin el primero el modelo pierde sus reglas, y sin la segunda
 * no sabe qué se le preguntó.
 */
function ajustarContexto(mensajes: MensajeModelo[]): MensajeModelo[] {
  // `content` es null cuando el mensaje del asistente fue una llamada a
  // herramienta en vez de texto. Ese mensaje ocupa contexto igualmente por sus
  // `tool_calls`, pero aqui solo se miden caracteres: cuenta como cero.
  const total = () => mensajes.reduce((a, m) => a + (m.content?.length ?? 0), 0);
  while (mensajes.length > 2 && total() > CONTEXTO_CHARS) {
    mensajes.splice(1, 1);
  }
  return mensajes;
}

// ── El turno ─────────────────────────────────────────────────────────────────

export interface PeticionChat {
  mensaje: string;
  sesionId?: string;
  /** Sede de contexto, si el usuario la fijó en la interfaz. */
  sucursalId?: number;
  /** Id de la tarea asíncrona, si el turno corre en segundo plano. */
  tareaId?: string;
  /** Señal para abortar la inferencia si el usuario cancela. */
  cancelacion?: AbortSignal;
  /**
   * Quién pregunta, tomado de la sesión verificada.
   *
   * Es obligatorio: sin él, las herramientas que llegan a la API no tendrían a
   * quién atribuir lo que hagan. El controlador lo construye desde `req.user`,
   * nunca desde el cuerpo — `PROHIBIDAS` rechaza `actorEmail`, `actorId` y
   * `rol` con un 400 precisamente para que no exista otra vía.
   */
  actor: IdentidadHumana;
}

/**
 * Cuántos tokens merece la pregunta.
 *
 * Cada token autorizado es un séptimo de segundo de espera en este equipo, así
 * que dar el máximo a una pregunta que se contesta en dos frases es regalar
 * veinte segundos de reloj sin ganar nada.
 */
export function presupuestoDe(pregunta: string): number {
  // Se normaliza antes de comparar, y los prefijos van SIN límite de palabra al
  // final. Los dos descuidos estaban aquí a la vez:
  //
  //   - `por qu[eé]\b` no casa "por qué": para la expresión regular la "é" no es
  //     carácter de palabra, y el límite exige que lo sea.
  //   - `cu[aá]nt\b` y `alternativ\b` no casan nunca: son prefijos, y detrás de
  //     ellos siempre viene otra letra ("cuántos", "alternativas").
  //
  // Las tres alternativas estaban muertas y sus preguntas caían al presupuesto
  // más caro —lo contrario de lo que este ajuste persigue—. Es el mismo error
  // que ya apareció en `guardas.ts` y en `plantillas.ts`.
  const t = pregunta
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
  if (/\b(por que|explica|explicame|compara|alternativ|motivo)/.test(t)) {
    return SALIDA_POR_TIPO.explicacion;
  }
  if (/\b(cuant|que hay|donde|cual|hay |total|resumen)/.test(t)) {
    return SALIDA_POR_TIPO.simple;
  }
  return SALIDA_POR_TIPO.complejo;
}

export async function conversar(pet: PeticionChat): Promise<RespuestaAgente> {
  const mensaje = pet.mensaje.trim();
  if (!mensaje) throw new AppError(400, 'Falta el campo "mensaje"');
  if (mensaje.length > PRESUPUESTO.maxMensajeChars) {
    throw new AppError(
      400,
      `La pregunta es demasiado larga (máx. ${PRESUPUESTO.maxMensajeChars} caracteres)`,
    );
  }

  const sesion = obtenerSesion(pet.sesionId);

  // ── Paso 1: el filtro, antes de gastar nada ────────────────────────────────
  const cortado = interceptar(mensaje);
  if (cortado) {
    recordar(sesion, mensaje, cortado.respuesta);
    return {
      respuesta: cortado.respuesta,
      modelo: AI_MODEL,
      skills: [],
      sesionId: sesion.id,
      promptVersion: VERSION,
      huboSimulacion: false,
      ruta: "FILTRO",
    };
  }

  // ── La identidad se fija UNA vez, aquí ─────────────────────────────────────
  //
  // Envuelve el turno entero, así que cubre los dos puntos donde se ejecuta una
  // herramienta —el atajo por intención y el ciclo de tool-calling— sin que
  // ninguno tenga que acordarse. Va DENTRO de `enCola` y no fuera: lo que se
  // encola es trabajo de esta persona, y si se estableciera antes, el contexto
  // abarcaría también la espera en cola de los turnos de otros.
  //
  // El filtro de arriba queda fuera a propósito: no llama a ninguna herramienta
  // y por tanto no necesita identidad para nada.
  return enCola(() => conIdentidad(pet.actor, () => turno(sesion, mensaje, pet)));
}

async function turno(
  sesion: Sesion,
  mensaje: string,
  pet: PeticionChat,
): Promise<RespuestaAgente> {
  const sucursalId = pet.sucursalId;
  const salidaTokens = presupuestoDe(mensaje);
  /** Si la tarea se canceló, no se empieza nada nuevo. */
  const vigente = () => !pet.tareaId || sigueViva(pet.tareaId);
  const limpio = limpiarInyeccion(mensaje);
  const usadas: string[] = [];
  const trazas: TrazaHerramienta[] = [];
  let huboSimulacion = false;

  // ── Atajo: si la frase dice sin ambigüedad qué herramienta toca ───────────
  //
  // Se ejecuta antes de hablar con el modelo, y el resultado se le da hecho.
  // Ahorra la inferencia entera que costaba decidir la herramienta —veinte
  // segundos largos en esta máquina— y evita el error que dio la primera prueba
  // real, cuando a "simula los traslados" el modelo respondió pidiendo un SKU.
  //
  // Si la frase es ambigua, `intencionDe` devuelve null y decide el modelo, que
  // es para lo que está.
  const datosPrevios: string[] = [];
  const atajo = intencionDe(limpio);
  if (atajo) {
    const herramienta = herramientaPorNombre(atajo.herramienta);
    if (herramienta) {
      const t0 = Date.now();
      const resultado = await herramienta.ejecutar(atajo.argumentos);
      trazas.push({
        nombre: herramienta.nombre,
        ms: Date.now() - t0,
        ok: resultado.ok,
        error: resultado.error,
      });
      if (resultado.ok) {
        usadas.push(herramienta.nombre);
        if (resultado.esSimulacion) huboSimulacion = true;

        // ── El atajo completo: herramienta y respuesta, sin modelo ─────────
        //
        // Para una respuesta cuya estructura es siempre la misma, el modelo
        // tarda veinte segundos en convertir ocho cifras en una frase que se
        // puede escribir aquí en un milisegundo. Y no puede equivocarse en un
        // número, porque no lo genera: lo copia.
        const plantilla = plantillaPara(herramienta.nombre, resultado.datos, limpio);
        if (plantilla) {
          recordar(sesion, mensaje, plantilla);
          registrar(trazas, usadas, "PLANTILLA");
          return {
            respuesta: plantilla,
            modelo: AI_MODEL,
            skills: usadas,
            sesionId: sesion.id,
            promptVersion: VERSION,
            huboSimulacion,
            ruta: "PLANTILLA",
          };
        }

        // Recortado a seiscientos caracteres. Con diez corridas o diez
        // recomendaciones descritas enteras, qwen2.5:1.5b tardaba mas de medio
        // minuto solo en digerirlas, y sumado a los cuarenta y cinco segundos
        // de arrancar en frio se pasaba del tope del turno.
        //
        // Se pierde detalle a proposito: para responder "que debo priorizar" o
        // "que auditorias hubo" bastan las primeras entradas, que ya vienen
        // ordenadas por importancia. Quien quiera el detalle lo pide.
        const texto = conOrigenDeclarado(describir(resultado.datos)).slice(
          0,
          LIMITE_DESCRIPCION_CHARS,
        );
        datosPrevios.push(
          `Resultado de la consulta (${herramienta.nombre}): ${texto}. ` +
            "Redacta una respuesta breve en español con estos datos. No copies esta línea.",
        );
      } else {
        datosPrevios.push(
          `La consulta ${herramienta.nombre} falló: ${resultado.error ?? "sin detalle"}. ` +
            "Dilo tal cual; no inventes cifras.",
        );
      }
    }
  }

  const mensajes: MensajeModelo[] = [
    { role: "system", content: PROMPT_SISTEMA },
    ...(sesion.resumen
      ? [{ role: "system" as const, content: `Contexto previo resumido: ${sesion.resumen}` }]
      : []),
    ...sesion.mensajes.map((m) => ({ role: m.rol, content: m.texto })),
    // Estos datos se obtuvieron ANTES de hablar con el modelo, por la via
    // rapida. No responden a ninguna llamada suya, asi que NO pueden ir como
    // role:"tool": ese rol exige un tool_call_id que aqui no existe y el
    // servidor rechazaria la conversacion entera. Van como contexto.
    ...datosPrevios.map((d) => ({
      role: "system" as const,
      content: `Dato ya consultado: ${d}`,
    })),
    {
      role: "user",
      content: sucursalId ? `[Sede de contexto: ${sucursalId}] ${limpio}` : limpio,
    },
  ];

  // Dos vueltas: la primera puede pedir herramientas, la segunda responde con
  // los datos. Una tercera solo serviría para que un modelo pequeño se pierda.
  const conCatalogo = datosPrevios.length === 0;
  const vueltas = conCatalogo ? 2 : 1;

  for (let vuelta = 1; vuelta <= vueltas; vuelta++) {
    if (!vigente()) return cancelado(sesion, usadas, huboSimulacion);
    const data = await llamarModeloSeguro(
      ajustarContexto(mensajes),
      conCatalogo && vuelta === 1,
      salidaTokens,
      pet.cancelacion,
    );
    // La respuesta va en `choices[0].message`, no en `message`.
    const salida = data.choices?.[0]?.message;
    const llamadas = salida?.tool_calls ?? [];

    if (llamadas.length === 0 || vuelta === vueltas) {
      const texto = (salida?.content ?? "").trim();
      const respuesta = texto || "No pude responder a eso. ¿Puedes concretar la pregunta?";
      recordar(sesion, mensaje, respuesta);
      registrar(trazas, usadas, "MODELO");
      return {
        respuesta,
        modelo: AI_MODEL,
        skills: usadas,
        sesionId: sesion.id,
        promptVersion: VERSION,
        huboSimulacion,
        ruta: "MODELO",
      };
    }

    // Se reenvia tal cual, con los `id` que asigno el servidor: son la unica
    // forma de emparejar cada resultado con su llamada.
    mensajes.push({
      role: "assistant",
      content: salida?.content ?? "",
      tool_calls: llamadas,
    });

    // ── Ejecución de herramientas, con los topes del turno ───────────────────
    let simulacionesEsteTurno = 0;
    for (const llamada of llamadas.slice(0, PRESUPUESTO.maxHerramientas)) {
      // Cancelar significa que no se empieza NADA nuevo, ni siquiera una
      // consulta barata: el usuario dijo que ya no le interesa.
      if (!vigente()) return cancelado(sesion, usadas, huboSimulacion);
      const nombre = llamada.function?.name ?? "";
      const herramienta = herramientaPorNombre(nombre);

      if (!herramienta) {
        // El modelo se la inventó. Se le dice, para que lo intente bien.
        mensajes.push({
          role: "tool",
          tool_call_id: llamada.id,
          content: JSON.stringify({ error: `la herramienta "${nombre}" no existe` }),
        });
        trazas.push({ nombre: nombre || "(sin nombre)", ms: 0, ok: false, error: "inexistente" });
        continue;
      }

      if (herramienta.esSimulacion && simulacionesEsteTurno >= PRESUPUESTO.maxSimulaciones) {
        mensajes.push({
          role: "tool",
          tool_call_id: llamada.id,
          content: JSON.stringify({ error: "solo se permite una simulación por turno" }),
        });
        continue;
      }

      const validacion = herramienta.validar(argumentosDe(llamada));
      if ("error" in validacion) {
        mensajes.push({
          role: "tool",
          tool_call_id: llamada.id,
          content: JSON.stringify({ error: validacion.error }),
        });
        trazas.push({ nombre, ms: 0, ok: false, error: "parámetros inválidos" });
        continue;
      }

      const t0 = Date.now();
      const resultado = await herramienta.ejecutar(validacion.valor);
      const ms = Date.now() - t0;

      if (herramienta.esSimulacion) simulacionesEsteTurno++;
      if (resultado.ok) {
        usadas.push(nombre);
        if (resultado.esSimulacion) huboSimulacion = true;
      }
      trazas.push({ nombre, ms, ok: resultado.ok, error: resultado.error });

      mensajes.push({
        role: "tool",
        tool_call_id: llamada.id,
        content: resultado.ok
          ? conOrigenDeclarado(describir(resultado.datos))
          : `No se pudo obtener el dato: ${resultado.error ?? "sin detalle"}. Dilo tal cual; no inventes cifras.`,
      });
    }
  }

  // Sin salida útil tras las dos vueltas.
  const respuesta = "No pude completar la consulta. ¿Puedes plantearla de otra forma?";
  recordar(sesion, mensaje, respuesta);
  registrar(trazas, usadas, "MODELO");
  return {
    respuesta,
    modelo: AI_MODEL,
    skills: usadas,
    sesionId: sesion.id,
    promptVersion: VERSION,
    huboSimulacion,
    ruta: "MODELO",
  };
}

/**
 * Lo que se devuelve cuando el usuario canceló a mitad.
 *
 * No se guarda en la memoria de la sesión: una conversación no debe recordar
 * una pregunta que se abandonó, porque el modelo la usaría de contexto para la
 * siguiente y arrastraría una intención que ya no existe.
 */
function cancelado(
  sesion: Sesion,
  usadas: string[],
  huboSimulacion: boolean,
): RespuestaAgente {
  return {
    respuesta: "Consulta cancelada.",
    modelo: AI_MODEL,
    skills: usadas,
    sesionId: sesion.id,
    promptVersion: VERSION,
    huboSimulacion,
    ruta: "CANCELADO",
  };
}

/**
 * Deja constancia de qué herramientas se usaron y cuánto tardaron.
 *
 * Nombre, duración y si funcionó. Ni el token, ni las URL internas, ni el
 * contenido de la conversación: un registro de uso no tiene por qué llevarse
 * por delante la privacidad de lo que la gente pregunta.
 */
function registrar(
  trazas: TrazaHerramienta[],
  usadas: string[],
  ruta: RutaDecision,
): void {
  const detalle = trazas
    .map((t) => `${t.nombre}${t.ok ? "" : `!${t.error ?? "error"}`}:${t.ms}ms`)
    .join(" ");
  // Ruta, herramientas y milisegundos. Ni la pregunta, ni la respuesta, ni el
  // token: un registro de uso no tiene por qué llevarse por delante la
  // privacidad de lo que la gente pregunta.
  console.log(`[agente] ruta=${ruta} herramientas=${usadas.length}/${trazas.length} ${detalle}`);
}

/** Cierra una sesión y olvida su conversación. */
export const cerrar = (id: string): boolean => cerrarSesion(id);
