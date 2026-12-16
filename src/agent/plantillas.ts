/**
 * Respuestas escritas sin modelo, a partir de los datos de una herramienta.
 *
 * ── Por qué existen ──────────────────────────────────────────────────────────
 *
 * "Simula los traslados" tarda veintidós segundos: uno en consultar y veintiuno
 * en que el modelo convierta ocho cifras en una frase. Esa frase se puede
 * escribir aquí, con las mismas cifras, en un milisegundo.
 *
 * No es un atajo por ahorrar: para una respuesta cuya estructura es siempre la
 * misma, un modelo de mil quinientos millones de parámetros no aporta nada y sí
 * añade dos riesgos —redondear una cifra, o inventarse la que falta—. La
 * plantilla no puede equivocarse en un número porque no lo genera: lo copia.
 *
 * ── La regla que no se rompe ─────────────────────────────────────────────────
 *
 * Ninguna plantilla inventa nada. Si un dato no viene de la herramienta, no
 * aparece en el texto. Cuando falta algo esencial, se devuelve `null` y decide
 * el modelo, que al menos puede pedir una aclaración.
 */

/** Lee un número de un objeto sin fiarse de su forma. */
const num = (d: Record<string, unknown>, k: string): number | null => {
  const v = d[k];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** Lee un texto no vacío. */
const txt = (d: Record<string, unknown>, k: string): string | null => {
  const v = d[k];
  return typeof v === "string" && v.trim() ? v.trim() : null;
};

/** Formatea pesos como se leen en Colombia. */
const pesos = (n: number): string => "$" + Math.round(n).toLocaleString("es-CO");

/** Une frases sin dejar dobles espacios ni puntos huérfanos. */
const parrafo = (...partes: (string | null)[]): string =>
  partes.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

const esObjeto = (d: unknown): d is Record<string, unknown> =>
  d !== null && typeof d === "object" && !Array.isArray(d);

// ── Simulaciones ─────────────────────────────────────────────────────────────

/**
 * Traslados simulados.
 *
 * Lo primero de la frase es que fue una simulación, y lo segundo que no se
 * movió nada. En ese orden y sin rodeos: si alguien lee solo la primera línea,
 * tiene que quedarse con lo importante.
 */
export function plantillaSimularTraslados(datos: unknown): string | null {
  if (!esObjeto(datos)) return null;
  const n = num(datos, "trasladosQueSeHarian");
  if (n === null) return null;

  const unidades = num(datos, "unidades");
  const valor = num(datos, "valorEstimado");
  const aprobacion = num(datos, "requeririanAprobacion") ?? 0;
  const omitidos = num(datos, "omitidos") ?? 0;
  const avisos = Array.isArray(datos.advertencias)
    ? (datos.advertencias as unknown[]).filter(Boolean).map(String)
    : [];

  if (n === 0) {
    return parrafo(
      "Simulación: no habría ningún traslado que hacer ahora mismo.",
      omitidos > 0 ? `Se descartaron ${omitidos} propuestas.` : null,
      "No se movió inventario.",
    );
  }

  return parrafo(
    `Simulación: se harían ${n} traslado${n === 1 ? "" : "s"}`,
    unidades !== null ? `moviendo ${unidades} unidades` : null,
    valor !== null ? `por ${pesos(valor)}.` : ".",
    "**No se movió inventario**: es una simulación.",
    aprobacion > 0
      ? `${aprobacion} ${aprobacion === 1 ? "necesitaría" : "necesitarían"} aprobación de un ADMIN por superar el tope automático.`
      : null,
    omitidos > 0 ? `Se omitieron ${omitidos} por no cumplir las condiciones.` : null,
    avisos.length ? `Avisos: ${avisos.slice(0, 3).join("; ")}.` : null,
    "Si quieres ejecutarlos de verdad, tiene que hacerlo un ADMIN.",
  );
}

/** Órdenes de compra simuladas. */
export function plantillaSimularReposicion(datos: unknown): string | null {
  if (!esObjeto(datos)) return null;
  const n = num(datos, "ordenesQueSeCrearian");
  if (n === null) return null;

  const unidades = num(datos, "unidades");
  const valor = num(datos, "valorEstimado");
  const omitidas = num(datos, "omitidas") ?? 0;
  const avisos = Array.isArray(datos.advertencias)
    ? (datos.advertencias as unknown[]).filter(Boolean).map(String)
    : [];

  if (n === 0) {
    return parrafo(
      "Simulación: no haría falta emitir ninguna orden de compra ahora.",
      omitidas > 0 ? `Se descartaron ${omitidas} propuestas.` : null,
      "No se creó ninguna orden.",
    );
  }

  return parrafo(
    `Simulación: se crearían ${n} ${n === 1 ? "orden" : "órdenes"} de compra`,
    unidades !== null ? `por ${unidades} unidades` : null,
    valor !== null ? `y ${pesos(valor)}.` : ".",
    "**No se creó ninguna orden de compra**: es una simulación.",
    omitidas > 0
      ? `Se omitieron ${omitidas}, normalmente por no tener proveedor con historial.`
      : null,
    avisos.length ? `Avisos: ${avisos.slice(0, 3).join("; ")}.` : null,
    "Emitirlas de verdad le corresponde a un ADMIN.",
  );
}

// ── Consultas ────────────────────────────────────────────────────────────────

/** Traslados que esperan una firma. */
export function plantillaPendientes(datos: unknown): string | null {
  if (!esObjeto(datos)) return null;
  const total = num(datos, "total");
  if (total === null) return null;

  if (total === 0) return "No hay ningún traslado esperando aprobación.";

  const lista = Array.isArray(datos.pendientes) ? datos.pendientes : [];
  const detalle = lista
    .slice(0, 3)
    .map((p) => {
      const x = p as Record<string, unknown>;
      const v = num(x, "valorEstimado");
      const c = num(x, "cantidad");
      return `#${x.id}${c !== null ? ` (${c} u.` : " ("}${v !== null ? `, ${pesos(v)}` : ""})`;
    })
    .join(", ");

  return parrafo(
    `Hay ${total} traslado${total === 1 ? "" : "s"} esperando aprobación`,
    detalle ? `: ${detalle}${total > 3 ? ", entre otros" : ""}.` : ".",
    "Superaron el tope que el sistema ejecuta solo, así que **los tiene que aprobar un ADMIN**.",
    "Yo no puedo aprobarlos.",
  );
}

/** Registro de corridas del día. */
export function plantillaAuditoria(datos: unknown): string | null {
  if (!esObjeto(datos)) return null;
  const total = num(datos, "total");
  if (total === null) return null;

  if (total === 0) return "No hay ninguna corrida registrada todavía.";

  const corridas = Array.isArray(datos.corridas) ? datos.corridas : [];
  const simuladas = corridas.filter(
    (c) => (c as Record<string, unknown>).modo === "SIMULACION",
  ).length;
  const reales = corridas.filter(
    (c) => (c as Record<string, unknown>).modo === "REAL",
  ).length;
  const fallidas = corridas.filter(
    (c) => (c as Record<string, unknown>).estado !== "EXITOSO",
  ).length;
  const valor = corridas.reduce((a, c) => {
    const v = num(c as Record<string, unknown>, "valor");
    return a + (v ?? 0);
  }, 0);

  return parrafo(
    `Hay ${total} corrida${total === 1 ? "" : "s"} en el registro.`,
    corridas.length
      ? `De las ${corridas.length} más recientes, ${simuladas} fueron simulaciones y ${reales} reales.`
      : null,
    fallidas > 0
      ? `${fallidas} no terminaron correctamente.`
      : corridas.length
        ? "Todas terminaron correctamente."
        : null,
    valor > 0 ? `Movieron ${pesos(valor)} en total.` : null,
  );
}

// ── Recomendaciones ──────────────────────────────────────────────────────────
//
// ── Lo que cambió en el Bloque R2, y por qué afectaba a estas dos ───────────
//
// `consultar_recomendaciones` devolvía un array pelado y estas plantillas
// sacaban el total de `lista.length`. Pero esa longitud era el tamaño de una
// PÁGINA —el servidor ordena por puntuación y corta a diez— y encima venía
// recortada por un filtro de cliente. Con cuarenta recomendaciones abiertas, la
// respuesta decía "Hay 4 acciones propuestas"; con la página llena de filas de
// reactivación, decía "No hay ninguna acción pendiente".
//
// Y lo decía SIN modelo: estas plantillas son la vía rápida, así que ninguna
// instrucción del prompt podía matizarlo. Lo que llegaba a la persona era una
// afirmación del sistema, y era falsa.
//
// Ahora la herramienta entrega `{total, mostradas, partial, …, data}` con el
// conteo real del servidor. Estas dos funciones distinguen siempre dos cosas
// que antes confundían: cuántas EXISTEN y cuántas se MOSTRARON.

/** El tipo cuyas filas llegan sin ningún detalle, por privacidad. Ver R2. */
const REACTIVACION = "REACTIVAR_CLIENTE";

/**
 * Lo que una plantilla de lista necesita saber: las filas y el total REAL.
 *
 * `total: null` significa "no se sabe cuántas hay", y es un estado legítimo que
 * se propaga hasta la redacción. No es cero y no es "ya está todo".
 */
type Muestra = { filas: unknown[]; total: number | null };

function muestraDe(datos: unknown): Muestra | null {
  if (esObjeto(datos)) {
    if (!Array.isArray(datos.data)) return null;
    const t = datos.total;
    return {
      filas: datos.data,
      total: typeof t === "number" && Number.isFinite(t) && t >= 0 ? t : null,
    };
  }
  // ── Un array suelto es una MUESTRA de total desconocido ─────────────────
  //
  // Se sigue aceptando por compatibilidad, pero su longitud NO se convierte en
  // un total: eso es justamente el error que este bloque arregla. Si llega un
  // array, la redacción cae en la rama de "total desconocido".
  if (Array.isArray(datos)) return { filas: datos, total: null };
  return null;
}

const tipoDe = (fila: unknown): string | null =>
  esObjeto(fila) ? txt(fila, "tipo") : null;

/** "1 recomendación" / "7 recomendaciones", sin pegarle un sufijo a la tilde. */
const recomendaciones = (n: number): string =>
  n === 1 ? "1 recomendación" : `${n} recomendaciones`;

// ── Por qué hacen falta estos dos (Bloque R4) ───────────────────────────────
//
// `recomendaciones()` concordaba el SUSTANTIVO y yo dejé fijos en plural el
// adjetivo y el verbo que lo acompañan. Con exactamente una fila salía "Hay 1
// recomendación abiertas" y "se muestran 1".
//
// Es la misma clase de descuido que ya vigilaba la prueba del plural de
// "acción": en español la concordancia no se arregla pegando una `s` al final
// de la frase, hay que escribir las dos formas. Así que se escriben.

/** "1 recomendación abierta" / "7 recomendaciones abiertas". */
const abiertas = (n: number): string =>
  n === 1 ? "1 recomendación abierta" : `${n} recomendaciones abiertas`;

/** El verbo que concuerda con lo mostrado: "se muestra 1" / "se muestran 4". */
const seMuestran = (n: number): string => (n === 1 ? "se muestra" : "se muestran");

/**
 * Qué decir cuando no llegó ninguna fila.
 *
 * Son tres situaciones distintas y antes las tres daban la misma frase, que
 * además era la peor de las tres: "No hay ninguna acción pendiente".
 */
function sinFilas(total: number | null): string {
  if (total === 0) {
    return "No hay recomendaciones abiertas para los filtros consultados.";
  }
  if (total === null) {
    return parrafo(
      "No recibí resultados suficientes para concluir que no existen recomendaciones.",
      "Puedo volver a consultarlas, o pedir un tipo concreto como reposición o traslado.",
    );
  }
  return parrafo(
    `Hay ${abiertas(total)}, pero esta consulta no devolvió ninguna fila.`,
    "Puedo pedir un tipo concreto, como reposición o traslado.",
  );
}

/** "Hay N abiertas; se muestran M." o, sin total, solo lo mostrado. */
function encabezado(total: number | null, mostradas: number): string {
  if (total === null) {
    return `En los resultados disponibles ${seMuestran(mostradas)} ${recomendaciones(mostradas)}.`;
  }
  if (total > mostradas) {
    return `Hay ${abiertas(total)}; ${seMuestran(mostradas)} ${mostradas}.`;
  }
  return `Hay ${abiertas(total)}.`;
}

/**
 * La frase de las filas que llegan sin detalle.
 *
 * No inventa acción, causa, cantidad ni impacto: esos campos no vienen, y es a
 * propósito. Tampoco dice cuántas hay de este tipo en la organización, porque
 * el contrato no emite conteos por tipo y deducirlos de la página sería
 * convertir una muestra en un agregado.
 */
function fraseReactivacion(cuantas: number): string {
  return cuantas === 1
    ? "Una de las recomendaciones recibidas es de reactivación de clientes; sus detalles individuales no se muestran en este asistente."
    : `${cuantas} de las recomendaciones recibidas son de reactivación de clientes; sus detalles individuales no se muestran en este asistente.`;
}

/**
 * Por qué el sistema propone una acción.
 *
 * Solo se usa si la recomendación trae las cuatro cosas que hacen falta para
 * explicarla. Si falta alguna, devuelve `null` y contesta el modelo: media
 * explicación es peor que pedir una aclaración.
 */
export function plantillaExplicarRecomendacion(datos: unknown): string | null {
  const m = muestraDe(datos);
  if (!m) return null;
  const { filas, total } = m;
  if (filas.length === 0) return null;

  // Una fila de reactivación no se puede explicar: llega solo con el tipo. Si
  // la primera es de esas, contesta el modelo — media explicación es peor que
  // pedir una aclaración, que es la regla que esta plantilla ya seguía.
  const primera = filas[0];
  if (!esObjeto(primera) || tipoDe(primera) === REACTIVACION) return null;

  const causa = txt(primera, "causa");
  const accion = txt(primera, "accion");
  const siNo = txt(primera, "siNoSeActua");
  if (!causa || !accion || !siNo) return null;

  const impacto = num(primera, "impacto");
  const confianza = txt(primera, "confianza");

  // ── "Otras mostradas" NO es "otras existentes" ─────────────────────────
  //
  // Antes esto era `lista.length - 1` presentado como el resto. Era el resto de
  // la PÁGINA, no de la organización, y con un total de cuarenta la frase
  // mentía por treinta y cinco.
  const otrasMostradas = filas.length - 1;
  const otrasExistentes = total === null ? null : total - 1;

  return parrafo(
    `**Situación.** ${causa}`,
    `**Acción sugerida.** ${accion}`,
    `**Si no se hace.** ${siNo}`,
    impacto !== null ? `**Impacto estimado.** ${pesos(impacto)}.` : null,
    confianza ? `Confianza en el dato: ${confianza.toLowerCase()}.` : null,
    otrasMostradas > 0
      ? `Se muestran ${otrasMostradas} propuesta${otrasMostradas === 1 ? "" : "s"} más` +
        (otrasExistentes !== null && otrasExistentes > otrasMostradas
          ? ` de ${otrasExistentes} abiertas en total; dime de cuál quieres el detalle.`
          : "; dime de cuál quieres el detalle.")
      : otrasExistentes !== null && otrasExistentes > 0
        ? `Hay ${otrasExistentes} propuesta${otrasExistentes === 1 ? "" : "s"} más abiertas que no se mostraron; puedo pedirlas por tipo.`
        : null,
    "**Siguiente paso seguro:** puedo simularlo para ver qué pasaría, sin mover nada.",
  );
}

/**
 * Qué mirar hoy.
 *
 * Es la única plantilla que puede ceder al modelo: si hay pocas propuestas y
 * claras, una lista basta; si hay muchas y variadas, sintetizarlas en prosa es
 * justo lo que un modelo hace mejor que una plantilla.
 */
export function plantillaPrioridades(datos: unknown): string | null {
  const m = muestraDe(datos);
  if (!m) return null;
  const { filas, total } = m;

  if (filas.length === 0) return sinFilas(total);

  const deInventario = filas.filter((r) => tipoDe(r) !== REACTIVACION);
  const reactivaciones = filas.length - deInventario.length;

  // ── Solo filas de reactivación ──────────────────────────────────────────
  //
  // Antes este caso NO existía: el filtro las borraba y la lista llegaba vacía,
  // así que la respuesta era "No hay ninguna acción pendiente" con decenas de
  // recomendaciones de inventario esperando fuera de la página.
  if (deInventario.length === 0) {
    return parrafo(
      encabezado(total, filas.length),
      fraseReactivacion(reactivaciones),
      "Para ver las de inventario puedo consultarlas por tipo: reposición, traslado, liquidación de stock o revisión de precio.",
    );
  }

  // El escape al modelo se mide sobre las filas que SÍ traen detalle: las de
  // reactivación añaden un tipo pero nada que resumir, y hacerlas contar aquí
  // mandaba al modelo consultas que la plantilla sabe escribir.
  const tipos = new Set(deInventario.map((r) => tipoDe(r)));
  if (tipos.size > 3) return null;

  const top = deInventario.slice(0, 3).map((r, i) => {
    const x = r as Record<string, unknown>;
    const impacto = num(x, "impacto");
    return `${i + 1}) ${txt(x, "accion") ?? "acción sin describir"}${
      impacto !== null ? ` — ${pesos(impacto)}` : ""
    }`;
  });

  // "Entre las recibidas", no "las prioridades de la organización": lo que se
  // ordenó aquí es una página, y el encabezado ya dijo cuántas hay en total.
  const seleccion =
    reactivaciones > 0
      ? `Entre las ${deInventario.length === 1 ? "recomendación" : "recomendaciones"} de inventario recibidas, por impacto empezaría por: ${top.join("; ")}.`
      : `Entre las recibidas, por impacto empezaría por: ${top.join("; ")}.`;

  return parrafo(
    encabezado(total, filas.length),
    reactivaciones > 0 ? fraseReactivacion(reactivaciones) : null,
    seleccion,
    "**Siguiente paso seguro:** puedo simular los traslados o la reposición para ver qué pasaría antes de tocar nada.",
  );
}

// ── Enrutado ─────────────────────────────────────────────────────────────────

/** Qué plantilla corresponde al resultado de cada herramienta. */
const PORHERRAMIENTA: Record<string, (d: unknown) => string | null> = {
  simular_traslados: plantillaSimularTraslados,
  simular_reposicion: plantillaSimularReposicion,
  listar_pendientes_aprobacion: plantillaPendientes,
  consultar_auditoria: plantillaAuditoria,
};

/**
 * Intenta responder sin modelo.
 *
 * `null` significa "esto no lo puedo escribir con lo que hay": entonces
 * responde el modelo. Nunca se rellena un hueco con una suposición.
 */
export function plantillaPara(
  herramienta: string,
  datos: unknown,
  pregunta: string,
): string | null {
  const directa = PORHERRAMIENTA[herramienta];
  if (directa) return directa(datos);

  if (herramienta === "consultar_recomendaciones") {
    // "Por qué" pide explicación; "qué hago" pide una lista de prioridades.
    // Se normaliza antes de comparar, como en el filtro de seguridad: un
    // limite de palabra pegado a una vocal acentuada no casa nunca, porque
    // para la expresion regular la "e" con tilde no es caracter de palabra.
    // Es el mismo descuido que ya aparecio tres veces en `guardas.ts`, y
    // aqui lo encontro la prueba.
    const t = pregunta
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "");
    const explicativa = /\b(por que|explica|explicame|motivo|razon)\b/.test(t);
    return explicativa
      ? plantillaExplicarRecomendacion(datos)
      : plantillaPrioridades(datos);
  }

  return null;
}
