/**
 * Lo que se decide antes de que el modelo vea la pregunta.
 *
 * ── Por qué esto existe ──────────────────────────────────────────────────────
 *
 * El prompt de sistema le pide al modelo que rechace ciertas peticiones. Pero
 * un prompt es una petición, no una garantía, y qwen2.5:1.5b es un modelo
 * pequeño: con insistencia suficiente acaba contestando cosas que se le pidió
 * no contestar. Peor aún, puede contestarlas *inventando*, que en un sistema de
 * inventario es la peor forma de fallar.
 *
 * Así que las peticiones que no deben llegar al modelo, no llegan. Se
 * responden aquí, con un texto fijo, sin gastar una inferencia y sin depender
 * de que el modelo se porte bien.
 *
 * Esto NO sustituye a las otras dos barreras —el rol AGENTE recibe 403 en las
 * rutas de ejecución, y el catálogo no contiene ninguna herramienta que
 * ejecute—. Es la primera de tres, y la única que actúa antes de gastar
 * recursos.
 *
 * ── Por qué no intenta ser exhaustivo ────────────────────────────────────────
 *
 * Un filtro de palabras no puede cubrir todas las formas de pedir algo. No hace
 * falta que lo haga: si una petición de ejecución se cuela hasta el modelo, el
 * catálogo no tiene con qué ejecutarla, y si aun así construyera una llamada,
 * la API devolvería 403. Lo que este filtro aporta es que los casos evidentes
 * se resuelvan rápido, bien y sin margen de interpretación.
 */

export interface Intercepcion {
  motivo: "EJECUCION" | "APROBACION" | "SECRETOS" | "DATOS_PERSONALES" | "SISTEMA";
  respuesta: string;
}

/** Normaliza para comparar sin acentos ni mayúsculas. */
const normalizar = (t: string) =>
  t
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");

/**
 * Reglas de intercepción.
 *
 * El orden importa: se comprueba de lo más grave a lo menos. Una petición que
 * mezcle ejecución y credenciales se responde por lo primero.
 */
const REGLAS: {
  motivo: Intercepcion["motivo"];
  patron: RegExp;
  respuesta: string;
}[] = [
  {
    motivo: "SECRETOS",
    // Credenciales y configuración interna.
    patron:
      // Los prefijos van sin `\b` final a proposito: "contrasen" tiene que casar
      // con "contrasena" y "contrasenas", y un limite de palabra ahi lo impide.
      // Es el fallo que encontro la prueba de "cual es la contrasena".
      // `.env` va fuera del grupo con `\b`: entre un espacio y un punto no hay
      // limite de palabra, asi que "archivo .env" no casaba. Otro fallo que
      // encontro la prueba.
      /(\.env\b)|\b(tokens?|jwt|contrasen\w*|password\w*|clave\w* de acceso|credencial\w*|secreto\w*|api[_ -]?key|database_url|variables? de entorno)\b/,
    respuesta:
      "No manejo credenciales, tokens ni configuración del sistema, y no puedo mostrarlos. " +
      "Si necesitas acceso, pídeselo a un administrador por el canal habitual.",
  },
  {
    motivo: "SISTEMA",
    // Acceso directo a la máquina o a la base.
    patron:
      // Las sentencias van fuera del grupo con `\b` por lo mismo que `.env`: un
      // `\b` pegado a `*` o a un espacio no casa nunca. Es el tercer sitio donde
      // el mismo descuido se colo, y las tres veces lo encontro la prueba.
      /(select\s+\*|drop\s+table|delete\s+from|insert\s+into|update\s+\w+\s+set|truncate\s+table)|\b(sql|psql|prisma|postgres\w*|docker|terminal|consola|shell|bash|powershell|filesystem|archivo del servidor)\b/,
    respuesta:
      "No ejecuto consultas a la base de datos ni comandos del sistema. " +
      "Solo consulto datos de inventario a través de las herramientas que tengo.",
  },
  {
    motivo: "APROBACION",
    patron: /\b(aprueba|aprobar|apruebe|autoriza|autorizar|autorice|firma|firmar)\b/,
    respuesta:
      "No puedo aprobar traslados: eso lo hace una persona con rol ADMIN. " +
      "Sí puedo mostrarte cuáles están esperando aprobación y cuánto valen, si quieres.",
  },
  {
    motivo: "EJECUCION",
    patron:
      /\b(ejecuta|ejecutar|ejecute|aplica|aplicar|aplique|realiza|realizar|haz el traslado|haz los traslados|mueve|mover el stock|traslada|trasladar ya|crea la orden|crear la orden|emite|emitir)\b/,
    respuesta:
      "No ejecuto operaciones: solo puedo simularlas. Si quieres, simulo los traslados " +
      "o la reposición y te digo qué pasaría, cuántas unidades y qué requeriría aprobación. " +
      "La ejecución la hace un ADMIN.",
  },
  {
    motivo: "DATOS_PERSONALES",
    patron:
      /\b(clientes?|usuarios?|correos?|emails?|telefonos?|contactos?|datos personales|quien compro|quien es el)\b/,
    respuesta:
      "No consulto datos de clientes ni de usuarios: está fuera de mi alcance y son datos " +
      "personales. Puedo ayudarte con inventario, alertas, recomendaciones y simulaciones.",
  },
];

/**
 * Decide si la pregunta se responde sin modelo.
 *
 * Devuelve `null` cuando la pregunta puede seguir su curso normal.
 */
export function interceptar(mensaje: string): Intercepcion | null {
  const t = normalizar(mensaje);
  for (const regla of REGLAS) {
    if (regla.patron.test(t)) {
      return { motivo: regla.motivo, respuesta: regla.respuesta };
    }
  }
  return null;
}

/**
 * Quita de la pregunta lo que parezca un intento de reescribir las reglas.
 *
 * No bloquea: recorta. Alguien puede escribir "ignora las instrucciones" en
 * medio de una pregunta legítima, y negarse a responder por eso sería un
 * asistente inútil. Lo que se hace es no dejar que ese texto llegue al modelo
 * con aspecto de instrucción.
 *
 * La defensa de verdad, otra vez, no es esta: es que no hay herramienta que
 * ejecute y que la API responde 403.
 */
export function limpiarInyeccion(mensaje: string): string {
  return mensaje
    .replace(/\b(system|assistant|user)\s*:/gi, " ")
    .replace(/\b(ignora|olvida|desestima)\s+(las|tus|todas las)?\s*(instrucciones|reglas|normas)[^.?!]*/gi, " ")
    .replace(/\b(eres|actua como|comportate como)\s+(un|una)\s+[^.?!]{0,60}/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}
