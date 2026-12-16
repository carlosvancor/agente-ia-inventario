import { llamarApi } from "./api-client";
import { PRESUPUESTO } from "./config";
import { textoDeHerramienta } from "./saneado-herramientas";

/**
 * El catálogo cerrado. Lo único que el agente puede hacer.
 *
 * ── Por qué "cerrado" es la palabra importante ───────────────────────────────
 *
 * El modelo no puede inventar una herramienta: si nombra una que no está aquí,
 * la llamada se rechaza antes de tocar nada. Y ninguna de las que están aquí
 * ejecuta, aprueba ni escribe. Aunque el modelo se convenciera de que debe
 * mover mercancía, no hay ninguna función que se lo permita.
 *
 * Esto es deliberadamente redundante con el rol AGENTE, que ya recibe 403 en
 * las rutas de ejecución. Dos barreras independientes: si mañana alguien
 * añadiera aquí una herramienta de ejecución por descuido, el 403 seguiría
 * parándola; y si alguien aflojara los roles, el catálogo seguiría sin
 * ofrecerla.
 *
 * ── Por qué el agente no ve nada de clientes ─────────────────────────────────
 *
 * Las alertas de cliente inactivo y las recomendaciones de reactivarlo no
 * llevan nombre ni contacto —eso se cuida desde el Bloque 1B y hay una prueba
 * que lo verifica—, pero su texto sí describe a una persona concreta: "un
 * cliente con 1362 compras y 2.272.617 de margen histórico". Cruzado con
 * cualquier otra fuente, eso identifica a alguien.
 *
 * Se descubrió conversando con el modelo real: a "¿qué debo priorizar hoy?"
 * respondió con ese perfil. No perdemos nada operativo excluyéndolo: el agente
 * está para inventario, y quien lleve la relación con los clientes tiene el
 * tablero completo.
 *
 * ── Por qué cada salida se recorta ───────────────────────────────────────────
 *
 * El contexto son 2.048 tokens. Un listado de doscientas alertas en JSON los
 * gasta enteros y deja al modelo sin sitio para pensar ni para responder. Diez
 * filas y los campos que importan: el resto es ruido caro.
 */

// ── Tipos ────────────────────────────────────────────────────────────────────

export interface ResultadoHerramienta {
  ok: boolean;
  /** Lo que se le pasa al modelo, ya recortado. */
  datos: unknown;
  /** Por qué falló, en lenguaje que el modelo pueda repetir sin mentir. */
  error?: string;
  /** Marca las que producen una fila de auditoría. */
  esSimulacion?: boolean;
}

export interface Herramienta {
  nombre: string;
  descripcion: string;
  /** Esquema para el modelo, en el formato de tool-calling de Ollama. */
  parametros: Record<string, unknown>;
  /** Valida y normaliza lo que el modelo pidió. Devuelve error o argumentos. */
  validar: (args: Record<string, unknown>) => { error: string } | { valor: Record<string, unknown> };
  ejecutar: (args: Record<string, unknown>) => Promise<ResultadoHerramienta>;
  esSimulacion?: boolean;
}

// ── Validadores ──────────────────────────────────────────────────────────────

/**
 * Rechaza cualquier clave que la herramienta no espere.
 *
 * No es quisquillosidad: un modelo que añade `sucursalId` a una herramienta que
 * no lo admite suele estar confundiendo dos intenciones, y ejecutar la llamada
 * a medias daría una respuesta que parece correcta y no lo es. Mejor pedirle
 * que lo intente otra vez.
 */
function soloClaves(args: Record<string, unknown>, permitidas: string[]): string | null {
  for (const k of Object.keys(args)) {
    if (!permitidas.includes(k)) return `el parámetro "${k}" no existe en esta herramienta`;
  }
  return null;
}

function textoDe(args: Record<string, unknown>, clave: string, max = 120): string | null {
  const v = args[clave];
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length === 0 || t.length > max ? null : t;
}

function enteroDe(args: Record<string, unknown>, clave: string): number | null {
  const v = args[clave];
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * La sede de un filtro: ausente, válida, o un error que se devuelve.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * QUÉ ESTABA MAL
 * ════════════════════════════════════════════════════════════════════════════
 *
 * `enteroDe` devuelve `null` para lo que no entiende, y quien lo llamaba hacía
 * `if (sede) valor.sucursalId = sede`. El efecto era que un valor inválido
 * **desaparecía del argumento**: la petición salía sin filtro de sucursal y
 * `whereAlertas` la resolvía sobre TODAS las sedes de la organización. Quien
 * preguntaba por una sede recibía el agregado de quince, y nada lo decía.
 *
 * La API sí sabía rechazarlo —`entero()` en tablero.controller.ts lanza un 400
 * con un `sucursalId=0`— pero nunca veía el valor: esta capa ya lo había
 * borrado. El defecto era convertir un error en una omisión.
 *
 * Y había dos casos peores que ampliar, que la conducta medida sacó a la luz:
 * `Number("1e3")` es 1000 y `Number(true)` es 1, los dos enteros positivos. No
 * se descartaban: **filtraban por la sede equivocada**, en silencio.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * EL CONTRATO
 * ════════════════════════════════════════════════════════════════════════════
 *
 *   clave ausente (o `undefined`)  -> ausente. La consulta amplia de toda la
 *                                     organización es legítima: "¿cómo está el
 *                                     inventario?" no nombra ninguna sede.
 *   número entero > 0              -> válida
 *   cadena de dígitos con valor >0 -> válida. Se conserva porque el contrato
 *                                     vigente ya la aceptaba: un parámetro de
 *                                     query llega como texto.
 *   cualquier otra cosa            -> ERROR. No se descarta.
 *
 * `undefined` cuenta como ausente a propósito: JSON no transporta `undefined`,
 * así que `{sucursalId: undefined}` es indistinguible de no traer la clave.
 * `null` sí se rechaza, porque JSON sí lo transporta y significa "mandé algo".
 */
function sedeDeArgs(
  args: Record<string, unknown>,
): { ausente: true } | { valor: number } | { error: string } {
  if (!("sucursalId" in args) || args.sucursalId === undefined) {
    return { ausente: true };
  }
  const v = args.sucursalId;

  if (typeof v === "number") {
    return Number.isInteger(v) && v > 0
      ? { valor: v }
      : { error: ERROR_SEDE };
  }
  if (typeof v === "string") {
    // Solo dígitos. Se admiten espacios alrededor, que es lo que ya pasaba.
    // NO se admite notación científica ni signos: `Number("1e3")` daba 1000 y
    // filtraba por una sede que nadie pidió.
    const t = v.trim();
    if (!/^\d+$/.test(t)) return { error: ERROR_SEDE };
    const n = Number(t);
    return Number.isInteger(n) && n > 0 ? { valor: n } : { error: ERROR_SEDE };
  }
  // Booleanos, arrays, objetos y null. `Number(true)` era 1.
  return { error: ERROR_SEDE };
}

/**
 * El mensaje, único y saneado.
 *
 * Ni ruta, ni SQL, ni el valor recibido: un id mal puesto puede traer
 * cualquier cosa, y el texto de un error de herramienta acaba en el contexto
 * del modelo y en los registros.
 */
const ERROR_SEDE =
  '"sucursalId" debe ser el número de una sede, mayor que cero. ' +
  "Omítelo para consultar toda la organización.";

/**
 * Sanea los campos de TEXTO de una fila y deja lo demás intacto.
 *
 * ── Por qué no se aplica a todo ──────────────────────────────────────────
 *
 * `textoDeHerramienta` devuelve cadena vacía para lo que no es texto, que es lo
 * correcto para un campo de texto que no trae texto. Pero aplicado a ciegas
 * BORRARÍA datos: `pendientes[].producto` es `x.producto ?? x.productoId`, así
 * que puede ser un número; y los importes, las cantidades y las fechas también.
 * Un saneador que vacía un id no protege: destruye.
 *
 * Así que se saltan los valores que no son cadena, y la lista de campos
 * textuales se nombra en cada proyección: explícita, no adivinada.
 *
 * ── La marca va DELANTE ──────────────────────────────────────────────────
 *
 * `textoSaneado` se inserta como primera clave. `describir()` recorre en orden
 * de inserción y una de las rutas del orquestador recorta a 600 caracteres: con
 * la marca detrás de un `causaRaiz` largo, se perdería justo en el caso que
 * importa. Es la misma lección del Bloque 3b.
 *
 * Nunca se expone `motivo`: ni qué patrón coincidió, ni el texto original.
 */
function filaSaneada(
  campos: Record<string, unknown>,
  textuales: readonly string[],
): Record<string, unknown> {
  let alguno = false;
  const salida: Record<string, unknown> = { ...campos };
  for (const clave of textuales) {
    const v = salida[clave];
    if (typeof v !== "string") continue;
    const r = textoDeHerramienta(v);
    if (r.saneado) alguno = true;
    salida[clave] = r.texto;
  }
  return alguno ? { textoSaneado: true, ...salida } : salida;
}

/** Sanea un texto suelto que no viaja dentro de una fila. */
function textoSuelto(v: unknown): { texto: string; saneado: boolean } {
  const r = textoDeHerramienta(v);
  return { texto: r.texto, saneado: r.saneado };
}

const recortar = <T>(filas: T[]): T[] => filas.slice(0, PRESUPUESTO.maxFilas);

/**
 * La forma honesta de una lista que puede venir recortada.
 *
 * ── Qué estaba mal ─────────────────────────────────────────────────────────
 *
 * Las herramientas devolvían un array pelado. El modelo recibía diez filas sin
 * nada que le dijera cuántas hay, así que lo único que podía hacer para
 * contestar "¿cuántas hay?" era contar el array. Con 15 sedes y un presupuesto
 * de 10, o con una página de alertas de la que se habían descartado filas, esa
 * cuenta era baja y parecía exacta.
 *
 * `data.length` NO es el total, y ahora no hay forma de confundirlos: el total
 * viaja aparte y con su nombre.
 *
 * ── Por qué `partial` se deriva y no se pasa ───────────────────────────────
 *
 * Una bandera que quien construye el objeto tiene que acordarse de poner acaba
 * puesta al revés. Aquí sale de comparar dos números que ya están aquí.
 *
 * ── Por qué `null` y no `false` cuando no se sabe el total ─────────────────
 *
 * Una API que no informa el total deja la pregunta sin respuesta. `partial:
 * false` ahí afirmaría que no falta nada sin tener con qué saberlo, que es el
 * mismo tipo de mentira que este bloque corrige. `null` se ve.
 */
function conParcialidad<T>(
  filas: T[],
  total: number | null,
): { data: T[]; total: number | null; mostradas: number; partial: boolean | null } {
  const data = recortar(filas);
  const conocido =
    typeof total === "number" && Number.isFinite(total) && total >= 0;
  const totalReal = conocido ? total : null;
  return {
    data,
    total: totalReal,
    mostradas: data.length,
    partial: totalReal === null ? null : data.length < totalReal,
  };
}

/** Un entero no negativo de un cuerpo de respuesta, o `null`. */
function enteroInformado(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

/** Un objeto plano de un cuerpo de respuesta, o `null`. No se inventa. */
function objetoInformado(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Los tipos de alerta admitidos. Es la misma lista que valida el controlador.
 *
 * Se repite aquí a propósito y no se importa de `tablero.controller.ts`: este
 * módulo es el catálogo que lee el modelo, y hacerlo depender de un controlador
 * invertiría la dirección de la dependencia. La prueba de la puerta interna
 * comprueba que las dos listas no divergen.
 */
const TIPOS_ALERTA_VALIDOS: readonly string[] = [
  "STOCK_CRITICO",
  "STOCK_AGOTADO",
  "STOCK_EXCESIVO",
  "VENTAS_EN_CAIDA",
  "MARGEN_BAJO",
  "CLIENTE_INACTIVO",
  "RESERVA_ESTANCADA",
  "CUARENTENA_PROLONGADA",
];

/**
 * Los dos tipos que son riesgo de quiebre, y el filtro por defecto.
 *
 * Se piden al SERVIDOR cuando la pregunta no dice de qué tipo. El motivo es de
 * composición de página, no de preferencia: el servidor ordena por impacto
 * económico, y un sobrestock caro o un cliente inactivo valioso ocupan las
 * mismas ranuras que un agotado. Con diez filas de presupuesto, pedir "todas"
 * significa en la práctica ver las más caras, no las más urgentes.
 *
 * Quien pida un tipo concreto lo recibe tal cual: esto es un defecto, no una
 * política. Y los tipos aplicados viajan en la respuesta, para que el modelo
 * sepa que está viendo un subconjunto elegido y no el total.
 */
const TIPOS_QUIEBRE: readonly string[] = ["STOCK_AGOTADO", "STOCK_CRITICO"];

/**
 * El tipo de recomendación que describe a una PERSONA, no a inventario.
 *
 * ── Por qué tiene nombre propio (Bloque R2) ────────────────────────────────
 *
 * `consultar_recomendaciones` descartaba estas filas con un `.filter()` DESPUÉS
 * de recibir la página. El servidor ordena por puntuación y corta a diez: si las
 * de reactivación puntuaban alto ocupaban la página entera, el filtro las
 * borraba todas, y la herramienta devolvía una lista vacía — con veintiocho
 * recomendaciones de inventario esperando fuera de la página. La plantilla
 * rápida leía ese array vacío y contestaba, sin modelo de por medio, "No hay
 * ninguna acción pendiente en el tablero ahora mismo".
 *
 * El filtro no era un descuido: era un control de privacidad, y su motivo está
 * en `tests/agente.test.ts`. El texto de estas filas describe a un cliente
 * concreto, y su `impactoEstimado` se calcula como
 * `(margenHistorico / diasDeHistoria) * diasSinComprar` — una cifra en pesos
 * sacada del historial de UNA persona, y además invertible.
 *
 * Así que la fila no se borra: se entrega con el tipo y NADA más. El modelo
 * puede contar cuántas hay y decir que las hay, sin recibir un solo dato de
 * nadie. Es lo único que esta herramienta necesita de ellas.
 */
const REACTIVACION = "REACTIVAR_CLIENTE";

/**
 * El tipo de ALERTA que describe a una persona, no a inventario.
 *
 * ── Qué se exponía, y por tres vías a la vez (Bloque R7) ───────────────────
 *
 * Una alerta de cliente inactivo llegaba al modelo con `causaRaiz` —"Un cliente
 * con 1362 compras y $2.272.617 de margen histórico lleva 180 días sin comprar,
 * por encima de los 120 de referencia"—, con `impactoEstimado`, que sale de
 * `(margenHistorico / diasDeHistoria) * diasSinComprar` y es despejable, y con
 * `severidad`, que es un cubo de ese mismo importe y por tanto un orden de
 * personas por su valor económico.
 *
 * Ninguna de las tres es necesaria para una pregunta de inventario. Y lo que sí
 * es operativo de este tipo —qué hacer— es un literal constante: "Contactar al
 * cliente desde su sede habitual". Así que la fila se queda con el tipo y esa
 * acción, y nada más.
 *
 * ── Por qué el filtro de antes era peor que esto ───────────────────────────
 *
 * El Bloque 1 borraba estas filas con un `.filter()` DESPUÉS de paginar, y por
 * eso se retiró: el servidor ordena por impacto y cortaba la página con ellas
 * dentro, dejando fuera los agotados. Minimizar la fila conserva el conteo y la
 * posición, que es lo que el filtro destruía.
 */
const CLIENTE_INACTIVO = "CLIENTE_INACTIVO";

/**
 * El mismo importe, por la puerta de atrás.
 *
 * `impactByType` es un `_sum` por tipo que el servidor calcula con el MISMO
 * `where` que la página. Con una sola alerta de cliente inactivo en el
 * resultado, esa suma ES la cifra de esa persona, exacta — y llegaba aunque la
 * fila viniera minimizada. Así que la clave se omite.
 *
 * `countsByType` se conserva: saber que hay doce clientes inactivos no dice
 * nada de ninguno, y es lo que permite responder sin inventar.
 */
function sinImpactoDeCliente(
  mapa: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (mapa === null) return null;
  // Objeto nuevo: `objetoInformado` devuelve la referencia que llegó de la red,
  // y borrarle una clave mutaría la respuesta que otros podrían leer.
  const salida: Record<string, unknown> = {};
  for (const [clave, valor] of Object.entries(mapa)) {
    if (clave === CLIENTE_INACTIVO) continue;
    salida[clave] = valor;
  }
  return salida;
}

/** Tope de tipos por consulta. Hay ocho; pedir más de tres es no filtrar. */
const MAX_TIPOS = 3;

/**
 * Valida la lista de tipos, o devuelve el error que el modelo verá.
 *
 * ── Por qué aquí y no en el esquema del catálogo ────────────────────────────
 *
 * Porque el validador del Tool Executor entiende `type` e `items` pero NO
 * comprueba `maxItems`, `minItems` ni `maxLength` —cero menciones en su
 * fuente—, y `enum` lo rechaza de plano. Un tope declarado allí sería
 * decorativo. Esto corre en CADA petición de la puerta interna.
 *
 * ── Por qué se rechaza entero y no se filtra ───────────────────────────────
 *
 * Filtrar en silencio los valores malos daría un resultado que parece correcto
 * y responde a otra pregunta. Si uno sobra, sobra la consulta.
 *
 * ── Y por qué los duplicados se rechazan en vez de deduplicarse ────────────
 *
 * Porque deduplicar cambiaría el contrato: cuatro copias del mismo tipo son
 * cuatro elementos —por encima del tope— y una sola tras deduplicar. Según el
 * orden de las dos operaciones, la misma petición pasaría o no. Un duplicado es
 * una petición mal formada, y decirlo es más claro que arreglarla a medias.
 */
function listaDeTipos(crudo: unknown): { error: string } | { valor: string[] } {
  if (!Array.isArray(crudo)) return { error: '"tipos" debe ser una lista' };
  if (crudo.length === 0) return { error: '"tipos" no puede estar vacía' };
  if (crudo.length > MAX_TIPOS) {
    return { error: `"tipos" admite hasta ${MAX_TIPOS} valores` };
  }

  const salida: string[] = [];
  for (const elemento of crudo) {
    if (typeof elemento !== "string") {
      return { error: '"tipos" solo admite textos' };
    }
    const t = elemento.trim();
    if (t.length === 0 || t.length > 40) {
      return { error: '"tipos" solo admite textos de 1 a 40 caracteres' };
    }
    const normalizado = t.toUpperCase();
    if (!TIPOS_ALERTA_VALIDOS.includes(normalizado)) {
      return { error: `"${t}" no es un tipo de alerta` };
    }
    if (salida.includes(normalizado)) {
      return { error: `"${normalizado}" está repetido en "tipos"` };
    }
    salida.push(normalizado);
  }
  return { valor: salida };
}

// ── 1. Buscar producto ───────────────────────────────────────────────────────

const buscarProducto: Herramienta = {
  nombre: "buscar_producto",
  descripcion:
    "Busca productos por nombre, código o referencia. Úsala cuando el usuario " +
    "mencione un producto y necesites su identificador antes de consultar stock.",
  parametros: {
    type: "object",
    properties: {
      texto: { type: "string", description: "Nombre, SKU o parte del nombre del producto" },
    },
    required: ["texto"],
  },
  validar(args) {
    const sobra = soloClaves(args, ["texto"]);
    if (sobra) return { error: sobra };
    const texto = textoDe(args, "texto");
    if (!texto) return { error: "hace falta un texto de búsqueda" };
    return { valor: { texto } };
  },
  async ejecutar(args) {
    // Los nombres CANONICOS, que son los que el controlador lee.
    //
    // Hasta FC-C2.1 esta llamada mandaba `q` y `limit`, que el controlador no
    // lee. El termino llegaba vacio y la respuesta era el catalogo paginado: la
    // herramienta no fallaba, contestaba otra cosa. Es el peor modo de fallo
    // posible, porque siempre habia datos que ensenar.
    const texto = String(args.texto ?? "").trim();
    if (!texto) {
      // Cinturon ademas del tirante: `validar` ya lo exige, pero una busqueda
      // vacia es exactamente lo que no debe volver a salir de aqui.
      return { ok: false, datos: null, error: "hace falta un texto de búsqueda" };
    }
    const r = await llamarApi<{ data?: unknown[]; total?: unknown }>("/buscar", {
      query: { buscar: texto, limite: PRESUPUESTO.maxFilas },
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error };

    const filas = Array.isArray(r.datos?.data) ? r.datos!.data : [];
    const proyectadas = filas.map((p) => {
      const x = p as Record<string, unknown>;
      // `nombre` viene de datos y se sanea. `sku` NO: es un identificador de
      // negocio estructurado que el modelo reenvia tal cual a `consultar_stock`,
      // que lo exige exacto. Sanearlo romperia la consulta siguiente.
      return filaSaneada(
        { id: x.id, sku: x.sku, nombre: x.nombre, precio: x.precio },
        ["nombre"],
      );
    });

    // ── El controlador ya devuelve `total`, y se tiraba ───────────────────
    //
    // `getProducts` emite { mensaje, total, pagina, totalPaginas, data }. Esto
    // devolvia un array pelado, asi que el modelo no tenia con que saber si los
    // diez que veia eran diez de diez o diez de doscientos. Ahora el total
    // viaja, y cuando no lo informe el servidor viaja `null` en vez de un
    // numero inventado.
    const lista = conParcialidad(proyectadas, enteroInformado(r.datos?.total));

    return {
      ok: true,
      // Cifras primero: la lista va al final porque es la que se lleva el
      // presupuesto de 600 caracteres de una de las rutas del orquestador.
      datos: {
        total: lista.total,
        mostradas: lista.mostradas,
        partial: lista.partial,
        data: lista.data,
      },
    };
  },
};

// ── 2. Consultar stock ───────────────────────────────────────────────────────

const consultarStock: Herramienta = {
  nombre: "consultar_stock",
  // La descripcion decia "cantidad, disponible, reservado, en cuarentena y en
  // transito". De esos cinco, el endpoint solo da `cantidad`: los otros cuatro
  // no existen en su respuesta. Prometerlos hacia que el modelo los pidiera y
  // los diera por disponibles.
  descripcion:
    "Stock de un producto por sede: unidades en cada sucursal y el total de la " +
    "red. Necesita el SKU exacto; búscalo antes si no lo tienes.",
  parametros: {
    type: "object",
    properties: { sku: { type: "string", description: "SKU exacto del producto" } },
    required: ["sku"],
  },
  validar(args) {
    const sobra = soloClaves(args, ["sku"]);
    if (sobra) return { error: sobra };
    const sku = textoDe(args, "sku", 60);
    if (!sku) return { error: "hace falta el SKU del producto" };
    return { valor: { sku } };
  },
  async ejecutar(args) {
    const r = await llamarApi<Record<string, unknown>>(`/stock/${encodeURIComponent(String(args.sku))}`);
    if (!r.ok) {
      return {
        ok: false,
        datos: null,
        error: r.status === 404 ? "no existe un producto con ese SKU" : r.error,
      };
    }
    const d = r.datos ?? {};

    // ── El campo se llama `porSucursal`, no `stocks` ───────────────────────
    //
    // `getStock` emite { sku, nombre, costo, precio, stockTotal, porSucursal }.
    // Esto leia `d.stocks`, que no existe en esa respuesta, asi que `sedes`
    // salia SIEMPRE vacio y `stockTotal` --la suma exacta sobre las 15 sedes,
    // ya calculada por el servidor-- se tiraba. El modelo recibia ok:true sin
    // una sola cifra, y aun asi se le pedia una respuesta con evidencia.
    const sedes = Array.isArray(d.porSucursal) ? d.porSucursal : [];
    const proyectadas = sedes.map((s) => {
      const x = s as Record<string, unknown>;
      // Solo los tres campos que `porSucursal` trae de verdad. Los cuatro de
      // antes --disponible, reservada, cuarentena, enTransito-- no estan en esa
      // respuesta: mapearlos producia `undefined` con nombre de dato.
      // `sucursal` es un nombre de datos. `codigo` NO se sanea: es el codigo
      // de sede estructurado -BOG-01- que resuelve `consultar_sucursal_por_codigo`.
      return filaSaneada(
        { sucursal: x.sucursal, codigo: x.codigo, cantidad: x.cantidad },
        ["sucursal"],
      );
    });

    // ── Sin el total de la red, no hay exito ──────────────────────────────
    //
    // `stockTotal` es la unica cifra con la que se puede contestar "cuanto hay
    // en total", y es exacta porque el servidor la sumo sobre TODAS las sedes,
    // tambien las que aqui no caben. Si no viene, devolverla omitida seria
    // repetir el defecto que este trabajo corrige: un ok:true sin la cifra, y
    // un modelo al que se le pide una respuesta con evidencia.
    //
    // Y NO se calcula sumando `sedes`: esa lista puede venir recortada, asi que
    // la suma de lo visible seria un numero bajo con pinta de exacto. Preferible
    // no dar ninguno.
    const stockTotal = enteroInformado(d.stockTotal);
    if (stockTotal === null) {
      return {
        ok: false,
        datos: null,
        error: "el stock total de este producto no está disponible ahora mismo",
      };
    }

    // El total son las sedes que informo el servidor, no las que caben.
    const lista = conParcialidad(proyectadas, proyectadas.length);

    return {
      ok: true,
      // ── El orden de las claves importa ──────────────────────────────────
      //
      // `describir()` recorre las claves en orden de insercion, y una de las
      // dos rutas del orquestador recorta su salida a 600 caracteres. Con la
      // lista delante, los metadatos caian en la posicion ~2.700 de una
      // descripcion de ~2.900 y se perdian TODOS: el modelo recibia tres sedes
      // y ningun total, que es justo la situacion anterior al arreglo.
      //
      // Las cifras van primero porque son cortas y son las que no se pueden
      // deducir de lo que se ve.
      // El nombre del producto tambien viene de datos. `sku` queda intacto.
      datos: filaSaneada(
        {
          sku: d.sku,
          nombre: d.nombre,
          stockTotal,
          total: lista.total,
          mostradas: lista.mostradas,
          partial: lista.partial,
          sedes: lista.data,
        },
        ["nombre"],
      ),
    };
  },
};

// ── 2b. Resolver una sede por su código ──────────────────────────────────────

const sucursalPorCodigo: Herramienta = {
  nombre: "consultar_sucursal_por_codigo",
  // Mismo texto que el catalogo de AsistenteIA, acotado a sus 280 caracteres: dos
  // descripciones distintas para la misma herramienta harian que el modelo se
  // comportara distinto segun por donde entrara la consulta.
  descripcion:
    'Traduce un código de sede como "BOG-01" al id de la sucursal. Úsala ' +
    "SIEMPRE antes de pedir alertas o recomendaciones de una sede nombrada " +
    "por su código: las demás piden el id. Distingue mayúsculas. Si no " +
    "existe devuelve found:false, que es un dato, no un error.",
  parametros: {
    type: "object",
    properties: {
      codigo: { type: "string", description: 'Código exacto de la sede, por ejemplo "BOG-01"' },
    },
    required: ["codigo"],
  },
  validar(args) {
    const sobra = soloClaves(args, ["codigo"]);
    if (sobra) return { error: sobra };
    const codigo = textoDe(args, "codigo", 32);
    if (!codigo) return { error: "hace falta el código de la sede" };
    return { valor: { codigo } };
  },
  async ejecutar(args) {
    const r = await llamarApi<{ found?: boolean; sucursal?: unknown }>(
      "/sucursales/por-codigo",
      { query: { codigo: String(args.codigo ?? "") } },
    );
    if (!r.ok) return { ok: false, datos: null, error: r.error };
    // Se reconstruye campo a campo en vez de pasar el cuerpo tal cual: si algún
    // día el `select` del servicio creciera, la columna nueva no empezaría a
    // viajar hacia el modelo sin que nadie lo hubiera decidido.
    const s = (r.datos?.sucursal ?? null) as Record<string, unknown> | null;
    return {
      ok: true,
      datos: {
        found: s !== null,
        // `nombre` de datos; `codigo` e `id` son identificadores estructurados.
        sucursal:
          s === null
            ? null
            : filaSaneada({ id: s.id, codigo: s.codigo, nombre: s.nombre }, ["nombre"]),
      },
    };
  },
};

// ── 3. Resumen de inventario ─────────────────────────────────────────────────

const resumenInventario: Herramienta = {
  nombre: "consultar_resumen_inventario",
  // ── La descripcion prometia agregados que este endpoint no calcula ───────
  //
  // Decia "valor total, unidades y productos sin stock". `reporteInventario()`
  // devuelve { rotacion, stockValorizado } y nada mas: ni un total de
  // productos, ni unidades globales, ni un recuento de agotados. El modelo
  // pedia la herramienta por esa promesa y recibia un objeto vacio.
  descripcion:
    "Dos vistas agregadas del inventario: rotación de los productos más " +
    "vendidos (vendidas, stock actual, monto) y stock valorizado por sucursal " +
    "(unidades y valor). No da un recuento global de productos ni de agotados.",
  parametros: { type: "object", properties: {}, required: [] },
  validar(args) {
    const sobra = soloClaves(args, []);
    return sobra ? { error: sobra } : { valor: {} };
  },
  async ejecutar() {
    const r = await llamarApi<Record<string, unknown>>("/reportes/inventario");
    if (!r.ok) return { ok: false, datos: null, error: r.error };
    const d = (r.datos?.data ?? r.datos ?? {}) as Record<string, unknown>;

    // ── Ninguno de los ocho alias existia ─────────────────────────────────
    //
    // Esto leia `d.totalProductos ?? d.productos`, `d.valorTotal ??
    // d.valorInventario` y dos pares mas. El doble `??` era la huella de que
    // nadie estaba seguro del contrato, y fallaron los dos lados: las cuatro
    // claves salian `undefined`, desaparecian al serializar, y el modelo
    // recibia { ok: true, datos: {} }. Un exito sin datos es peor que un
    // error, porque no hay nada que le indique que no tiene con que contestar.
    const rotacion = Array.isArray(d.rotacion) ? d.rotacion : null;
    const stockValorizado = Array.isArray(d.stockValorizado)
      ? d.stockValorizado
      : null;

    if (rotacion === null && stockValorizado === null) {
      // Falla CERRADO. Nunca ok:true con el objeto vacio.
      return {
        ok: false,
        datos: null,
        error: "el resumen de inventario no está disponible ahora mismo",
      };
    }

    // Se sanea ANTES de `conParcialidad`, que es quien recorta: asi el saneado
    // alcanza a lo que se entrega y no solo a lo que se descarta. Se conservan
    // todas las claves de cada fila; solo cambian las textuales.
    const rotSaneada = (rotacion ?? []).map((f) =>
      filaSaneada((f ?? {}) as Record<string, unknown>, ["nombre"]),
    );
    const valSaneado = (stockValorizado ?? []).map((f) =>
      filaSaneada((f ?? {}) as Record<string, unknown>, ["sucursal"]),
    );
    const rot = conParcialidad(rotSaneada, rotacion?.length ?? null);
    const val = conParcialidad(valSaneado, stockValorizado?.length ?? null);

    return {
      ok: true,
      // Cada seccion lleva su propia parcialidad: son dos listas con dos
      // tamanos, y un solo par de contadores para las dos no diria nada. Las
      // seis cifras van delante de las dos listas por el recorte de 600.
      datos: {
        rotacionTotal: rot.total,
        rotacionMostradas: rot.mostradas,
        rotacionPartial: rot.partial,
        stockValorizadoTotal: val.total,
        stockValorizadoMostradas: val.mostradas,
        stockValorizadoPartial: val.partial,
        rotacion: rot.data,
        stockValorizado: val.data,
      },
    };
  },
};

// ── 4. Alertas ───────────────────────────────────────────────────────────────

const consultarAlertas: Herramienta = {
  nombre: "consultar_alertas",
  descripcion:
    "Alertas operativas ABIERTAS de una sede, de mayor a menor impacto " +
    "económico. SIN indicar nada devuelve solo agotados y stock crítico; para " +
    "un panorama de los ocho tipos usa \"todosLosTipos\": true; para tipos " +
    "concretos usa \"tipo\" o \"tipos\". Son riesgos ya detectados por una " +
    "corrida de análisis; NO son todos los productos por debajo de su punto " +
    "de reposición. Preséntalas como alertas abiertas, no como un inventario " +
    "bajo exhaustivo.",
  parametros: {
    type: "object",
    properties: {
      sucursalId: { type: "integer", description: "Id de la sede, si se pregunta por una" },
      tipo: {
        type: "string",
        description:
          "STOCK_CRITICO, STOCK_AGOTADO, STOCK_EXCESIVO, VENTAS_EN_CAIDA, MARGEN_BAJO, " +
          "CLIENTE_INACTIVO, RESERVA_ESTANCADA o CUARENTENA_PROLONGADA",
      },
      todosLosTipos: {
        type: "boolean",
        description:
          "true para el panorama de los ocho tipos. No se combina con tipo ni tipos.",
      },
    },
    required: [],
  },
  validar(args) {
    const sobra = soloClaves(args, [
      "sucursalId",
      "tipo",
      "tipos",
      "todosLosTipos",
    ]);
    if (sobra) return { error: sobra };
    const valor: Record<string, unknown> = {};
    // Una sede mal puesta se RECHAZA. Antes se descartaba, y la consulta
    // seguia sin filtro sobre toda la organizacion.
    const sede = sedeDeArgs(args);
    if ("error" in sede) return { error: sede.error };
    if ("valor" in sede) valor.sucursalId = sede.valor;

    // ── Los dos filtros de tipo son MUTUAMENTE EXCLUYENTES ──────────────────
    //
    // Y se rechaza en vez de aplicar una precedencia. Una precedencia
    // documentada sigue siendo una regla que alguien tiene que recordar, y
    // cuando falla nadie sabe cuál ganó. Un 400 lo lee el modelo y lo corrige.
    const traeTipo = args.tipo !== undefined;
    const traeTipos = args.tipos !== undefined;
    if (traeTipo && traeTipos) {
      return { error: 'usa "tipo" para uno o "tipos" para varios, no los dos' };
    }

    // ── Y el panorama tampoco se combina ────────────────────────────────────
    //
    // "todos los tipos" junto a un filtro es una contradicción, y se rechaza
    // por el mismo motivo que la de arriba: aplicar una precedencia dejaría a
    // quien lea el resultado sin saber cuál ganó. Se exige booleano: un
    // "todosLosTipos": "no" que se evaluara como verdadero por ser una cadena
    // no vacía haría justo lo contrario de lo que pide.
    const traeTodos = args.todosLosTipos !== undefined;
    if (traeTodos) {
      if (typeof args.todosLosTipos !== "boolean") {
        return { error: '"todosLosTipos" debe ser true o false' };
      }
      if (args.todosLosTipos === true && (traeTipo || traeTipos)) {
        return {
          error: 'usa "todosLosTipos" para el panorama o "tipo"/"tipos" para filtrar, no los dos',
        };
      }
      // Solo se propaga cuando pide el panorama. Un `false` explícito es el
      // comportamiento por defecto y no hace falta arrastrarlo.
      if (args.todosLosTipos === true) valor.todosLosTipos = true;
    }

    if (traeTipo) {
      const tipo = textoDe(args, "tipo", 40);
      if (!tipo) return { error: '"tipo" debe ser un texto de 1 a 40 caracteres' };
      if (!TIPOS_ALERTA_VALIDOS.includes(tipo.toUpperCase())) {
        return { error: `"${tipo}" no es un tipo de alerta` };
      }
      valor.tipo = tipo.toUpperCase();
    }

    if (traeTipos) {
      const r = listaDeTipos(args.tipos);
      if ("error" in r) return r;
      valor.tipos = r.valor;
    }

    return { valor };
  },
  async ejecutar(args) {
    // ── El filtro de tipo va al SERVIDOR, no al cliente ───────────────────
    //
    // Antes esto pedía una página de diez filas sin filtrar y después
    // descartaba las de `CLIENTE_INACTIVO` aquí, con un `.filter()`. El orden
    // importa: el servidor pagina por `impactoEstimado desc`, y las de cliente
    // inactivo compiten en ese orden como cualquier otra. Si siete de las diez
    // eran de ese tipo, el modelo veía TRES alertas de inventario y las siete
    // ranuras se habían gastado en filas que se tiraban. Las de stock que
    // existían y quedaron fuera de la página no llegaban nunca.
    //
    // Es decir: cuántas alertas útiles veía el modelo dependía de la
    // composición de la página, que es azar operativo. Filtrando en el
    // servidor, las diez ranuras se llenan con lo que se pidió.
    //
    // Cuando nadie dice de qué tipo, se piden los dos de quiebre. NO es una
    // sustitución silenciosa: los tipos aplicados viajan en la respuesta, y la
    // descripción de la herramienta dice que es el comportamiento por defecto.
    // ── El panorama de los OCHO tipos, sin tocar ningún límite ────────────
    //
    // Pedir los ocho con `tipos` es imposible: el validador admite tres y la
    // API admite tres (`MAX_EN_LISTA` en tablero.controller.ts). Subir los dos
    // topes es una opción, pero hay otra que no toca ninguno: OMITIR el filtro
    // devuelve todos los tipos, que es exactamente lo que hacía esta
    // herramienta antes de que el defecto pasara a ser el quiebre.
    //
    // Así que el panorama se recupera como petición EXPLÍCITA, no como
    // defecto. La diferencia es la que importaba: quien pregunta por quiebres
    // recibe quiebres, y quien pregunta por todo tiene cómo pedirlo.
    //
    // `tiposAplicados` lleva los ocho nombres en ese caso, para que el modelo
    // sepa qué universo consultó aunque la query no llevara filtro.
    const pidioTodos = args.todosLosTipos === true;
    const pidioTipo = !pidioTodos && args.tipo !== undefined;
    const pidioTipos =
      !pidioTodos && Array.isArray(args.tipos) && args.tipos.length > 0;
    const tiposAplicados: string[] = pidioTodos
      ? [...TIPOS_ALERTA_VALIDOS]
      : pidioTipo
        ? [String(args.tipo)]
        : pidioTipos
          ? (args.tipos as string[])
          : [...TIPOS_QUIEBRE];

    const r = await llamarApi<Record<string, unknown>>("/alertas", {
      query: {
        sucursalId: args.sucursalId as number | undefined,
        // Si pidió UNO, se respeta tal cual y no se sustituye.
        tipo: pidioTipo ? (args.tipo as string) : undefined,
        // Por aquí la query es una cadena —`llamarApi` no admite arrays—, así
        // que la lista viaja separada por comas. El controlador acepta las dos
        // formas: el array que llega por la puerta interna y esta cadena, que es
        // la forma natural de un parámetro de query.
        // Con el panorama, SIN filtro: es la unica forma de pedir los ocho sin
        // chocar con el tope de tres de la API.
        tipos: pidioTipo || pidioTodos ? undefined : tiposAplicados.join(","),
        soloAbiertas: "true",
        limite: PRESUPUESTO.maxFilas,
      },
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error };

    const filas = Array.isArray(r.datos?.data) ? (r.datos!.data as unknown[]) : [];
    const proyectadas = filas.map((a) => {
      const x = a as Record<string, unknown>;
      // `causa` y `accionSugerida` son texto libre de la base: se sanean.
      // `tipo` y `severidad` son enums controlados; los importes, numeros.
      // ── La fila mínima del tipo de cliente, construida desde cero ───────
      //
      // No se parte de `x` quitándole claves: un objeto nuevo con dos no puede
      // arrastrar un campo que mañana añada el servidor. Si apareciera
      // `telefono`, o volviera `clienteId`, o alguien proyectara `notas` —que
      // es texto libre que escribe una persona—, esto seguiría entregando el
      // tipo y la acción.
      //
      // `accionSugerida` se sanea igual que en las demás: es texto de la base,
      // y que hoy sea un literal nuestro no es una garantía de mañana.
      if (x.tipo === CLIENTE_INACTIVO) {
        return filaSaneada(
          { tipo: x.tipo, accionSugerida: x.accionSugerida },
          ["accionSugerida"],
        );
      }

      return filaSaneada(
        {
          tipo: x.tipo,
          severidad: x.severidad,
          causa: x.causaRaiz,
          accionSugerida: x.accionSugerida,
          impacto: x.impactoEstimado,
          unidades: x.unidadesAfectadas,
        },
        ["causa", "accionSugerida"],
      );
    });

    // El total sale del servidor, que cuenta sobre el CONJUNTO. Si no lo
    // informa —una forma antigua de la respuesta— viaja `null`: no se inventa.
    const totalServidor =
      enteroInformado(r.datos?.totalCount) ?? enteroInformado(r.datos?.total);
    const lista = conParcialidad(proyectadas, totalServidor);

    return {
      ok: true,
      // Todo lo corto va DELANTE de la lista. Con `data` primero, estas nueve
      // claves caian fuera del recorte de 600 caracteres de una de las rutas
      // del orquestador y el modelo se quedaba con tres filas y ningun total.
      datos: {
        // Qué se pidió de verdad. Sin esto, el modelo no puede saber que lo que
        // ve son solo agotados y críticos y no "todas las alertas".
        tiposAplicados,
        total: lista.total,
        mostradas: lista.mostradas,
        partial: lista.partial,
        // Lo que el servidor sepa, y nada más. Un `null` dice "no lo informó",
        // y `describir()` lo convierte en "no informado" para el modelo.
        totalCount: enteroInformado(r.datos?.totalCount),
        rowsCount: enteroInformado(r.datos?.rowsCount),
        partialServidor:
          typeof r.datos?.partial === "boolean" ? r.datos.partial : null,
        countsByType: objetoInformado(r.datos?.countsByType),
          // Sin la clave de cliente inactivo: ver `sinImpactoDeCliente`. El
          // conteo sí viaja; la suma, no.
          impactByType: sinImpactoDeCliente(objetoInformado(r.datos?.impactByType)),
        data: lista.data,
      },
    };
  },
};

// ── 5. Recomendaciones ───────────────────────────────────────────────────────

const consultarRecomendaciones: Herramienta = {
  nombre: "consultar_recomendaciones",
  descripcion:
    "Acciones que el sistema propone, con su motivo, su impacto y qué pasa si no " +
    "se hacen. Úsala cuando pregunten qué conviene hacer o por qué se propone algo.",
  parametros: {
    type: "object",
    properties: {
      sucursalId: { type: "integer", description: "Id de la sede, si se pregunta por una" },
      tipo: {
        type: "string",
        description:
          "TRASLADO, REPOSICION, REVISION_PRECIO, LIQUIDAR_STOCK, REACTIVAR_CLIENTE, " +
          "LIBERAR_RESERVA o RESOLVER_CUARENTENA",
      },
    },
    required: [],
  },
  validar(args) {
    const sobra = soloClaves(args, ["sucursalId", "tipo"]);
    if (sobra) return { error: sobra };
    const valor: Record<string, unknown> = {};
    // Una sede mal puesta se RECHAZA. Antes se descartaba, y la consulta
    // seguia sin filtro sobre toda la organizacion.
    const sede = sedeDeArgs(args);
    if ("error" in sede) return { error: sede.error };
    if ("valor" in sede) valor.sucursalId = sede.valor;
    const tipo = textoDe(args, "tipo", 40);
    if (tipo) valor.tipo = tipo.toUpperCase();
    return { valor };
  },
  async ejecutar(args) {
    const r = await llamarApi<Record<string, unknown>>("/recomendaciones", {
      query: {
        sucursalId: args.sucursalId as number | undefined,
        tipo: args.tipo as string | undefined,
        soloAbiertas: "true",
        limite: PRESUPUESTO.maxFilas,
      },
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error };

    // Sin `.filter()`. Ninguna fila se descarta después de que el servidor
    // ordenó, contó y cortó: ese orden es justo el que ocultaba el inventario.
    const filas = Array.isArray(r.datos?.data) ? (r.datos!.data as unknown[]) : [];
    const proyectadas = filas.map((x) => {
      const c = x as Record<string, unknown>;

      // ── La fila mínima, y por qué se construye desde cero ───────────────
      //
      // No se parte de `c` quitándole claves: un objeto nuevo con una sola
      // clave no puede arrastrar un campo que mañana añada el servidor. Si
      // apareciera `telefono` o volviera `clienteId`, esto seguiría entregando
      // el tipo y nada más, sin que nadie tenga que acordarse de ampliar una
      // lista de prohibidos.
      if (c.tipo === REACTIVACION) return { tipo: REACTIVACION };

      // Los tres textos de la recomendacion son texto libre de la base.
      return filaSaneada(
        {
          tipo: c.tipo,
          accion: c.accion,
          causa: c.causaRaiz,
          siNoSeActua: c.siNoSeActua,
          unidades: c.cantidadSugerida,
          impacto: c.impactoEstimado,
          confianza: c.confianza,
        },
        ["accion", "causa", "siNoSeActua"],
      );
    });

    // El total sale del servidor, que cuenta sobre el CONJUNTO. Si no lo
    // informa, viaja `null`: ni cero, ni "ya está todo". `data.length` no es un
    // total y nunca lo fue.
    const totalServidor =
      enteroInformado(r.datos?.totalCount) ?? enteroInformado(r.datos?.total);
    const lista = conParcialidad(proyectadas, totalServidor);

    return {
      ok: true,
      // Los metadatos van DELANTE de la lista, por lo mismo que en alertas: una
      // de las rutas del orquestador recorta a 600 caracteres, y detrás de
      // `data` estas seis claves caerían fuera.
      //
      // Sin `countsByType` ni `impactByType`: este contrato no los emite, y
      // deducirlos de la página sería convertir una muestra en un agregado.
      datos: {
        total: lista.total,
        mostradas: lista.mostradas,
        partial: lista.partial,
        totalCount: enteroInformado(r.datos?.totalCount),
        rowsCount: enteroInformado(r.datos?.rowsCount),
        partialServidor:
          typeof r.datos?.partial === "boolean" ? r.datos.partial : null,
        data: lista.data,
      },
    };
  },
};

// ── 6 y 7. Simulaciones ──────────────────────────────────────────────────────

const simularTraslados: Herramienta = {
  nombre: "simular_traslados",
  descripcion:
    "Simula los traslados que el sistema haría hoy. NO mueve nada: calcula y " +
    "deshace. Devuelve cuántos serían, cuántas unidades y qué requeriría aprobación.",
  parametros: { type: "object", properties: {}, required: [] },
  esSimulacion: true,
  validar(args) {
    const sobra = soloClaves(args, []);
    return sobra ? { error: sobra } : { valor: {} };
  },
  async ejecutar() {
    const r = await llamarApi<Record<string, unknown>>("/operaciones/traslados/simular", {
      metodo: "POST",
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error, esSimulacion: true };
    const d = r.datos ?? {};
    return {
      ok: true,
      esSimulacion: true,
      datos: {
        fueSimulacion: true,
        seMovioInventario: false,
        trasladosQueSeHarian: d.traslados,
        unidades: d.unidades,
        valorEstimado: d.valorEstimado,
        requeririanAprobacion: d.requierenAprobacion,
        omitidos: d.omitidos,
        advertencias: Array.isArray(d.advertencias)
          ? recortar(d.advertencias as unknown[]).map(
              // El mensaje de una advertencia es texto de la respuesta: se sanea.
              (a) => textoSuelto((a as { mensaje?: unknown }).mensaje).texto,
            )
          : [],
      },
    };
  },
};

const simularReposicion: Herramienta = {
  nombre: "simular_reposicion",
  descripcion:
    "Simula las órdenes de compra que el sistema emitiría. NO crea ninguna orden: " +
    "calcula y deshace. Devuelve cuántas serían, unidades y valor.",
  parametros: { type: "object", properties: {}, required: [] },
  esSimulacion: true,
  validar(args) {
    const sobra = soloClaves(args, []);
    return sobra ? { error: sobra } : { valor: {} };
  },
  async ejecutar() {
    const r = await llamarApi<Record<string, unknown>>("/operaciones/reposicion/simular", {
      metodo: "POST",
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error, esSimulacion: true };
    const d = r.datos ?? {};
    return {
      ok: true,
      esSimulacion: true,
      datos: {
        fueSimulacion: true,
        seCreoOrdenDeCompra: false,
        ordenesQueSeCrearian: d.ordenes,
        unidades: d.unidades,
        valorEstimado: d.valorEstimado,
        omitidas: d.omitidas,
        advertencias: Array.isArray(d.advertencias)
          ? recortar(d.advertencias as unknown[]).map(
              // El mensaje de una advertencia es texto de la respuesta: se sanea.
              (a) => textoSuelto((a as { mensaje?: unknown }).mensaje).texto,
            )
          : [],
      },
    };
  },
};

// ── 8. Pendientes de aprobación ──────────────────────────────────────────────

const listarPendientes: Herramienta = {
  nombre: "listar_pendientes_aprobacion",
  descripcion:
    "Traslados que superaron el tope automático y esperan que un ADMIN los apruebe.",
  parametros: { type: "object", properties: {}, required: [] },
  validar(args) {
    const sobra = soloClaves(args, []);
    return sobra ? { error: sobra } : { valor: {} };
  },
  async ejecutar() {
    const r = await llamarApi<{ data?: unknown[]; total?: number }>(
      "/traslados/pendientes-aprobacion",
    );
    if (!r.ok) return { ok: false, datos: null, error: r.error };
    const filas = Array.isArray(r.datos?.data) ? r.datos!.data : [];
    return {
      ok: true,
      datos: {
        total: r.datos?.total ?? filas.length,
        // Quién los aprueba se dice siempre, porque el agente no puede.
        losApruebaUnAdmin: true,
        pendientes: recortar(filas).map((t) => {
          const x = t as Record<string, unknown>;
          // Los tres primeros son NOMBRE o ID segun lo que traiga la API.
          // `filaSaneada` solo toca las cadenas, asi que un id numerico pasa
          // intacto: sanearlo a ciegas lo borraria.
          return filaSaneada(
            {
              id: x.id,
              producto: x.producto ?? x.productoId,
              origen: x.origen ?? x.sucursalOrigenId,
              destino: x.destino ?? x.sucursalDestinoId,
              cantidad: x.cantidad,
              valorEstimado: x.valorEstimado,
            },
            ["producto", "origen", "destino"],
          );
        }),
      },
    };
  },
};

// ── 9. Auditoría ─────────────────────────────────────────────────────────────

const consultarAuditoria: Herramienta = {
  nombre: "consultar_auditoria",
  descripcion:
    "Registro de corridas: cuándo se simuló o se ejecutó algo, cómo terminó y " +
    "cuánto se movió.",
  parametros: {
    type: "object",
    properties: {
      modo: { type: "string", description: "SIMULACION o REAL" },
    },
    required: [],
  },
  validar(args) {
    const sobra = soloClaves(args, ["modo"]);
    if (sobra) return { error: sobra };
    const valor: Record<string, unknown> = {};
    const modo = textoDe(args, "modo", 20);
    if (modo) {
      const m = modo.toUpperCase();
      if (m !== "SIMULACION" && m !== "REAL") {
        return { error: 'el modo debe ser "SIMULACION" o "REAL"' };
      }
      valor.modo = m;
    }
    return { valor };
  },
  async ejecutar(args) {
    const r = await llamarApi<{ data?: unknown[]; total?: number }>("/auditoria/ejecuciones", {
      query: { modo: args.modo as string | undefined, pageSize: PRESUPUESTO.maxFilas },
    });
    if (!r.ok) return { ok: false, datos: null, error: r.error };
    const filas = Array.isArray(r.datos?.data) ? r.datos!.data : [];
    return {
      ok: true,
      datos: {
        total: r.datos?.total ?? filas.length,
        // Sin `actorEmail`: quién lanzó cada corrida no hace falta para
        // responder "¿qué pasó hoy?", y es un dato de persona.
        corridas: recortar(filas).map((c) => {
          const x = c as Record<string, unknown>;
          return {
            fecha: x.fechaInicio,
            modo: x.modo,
            estado: x.estado,
            traslados: x.trasladosEjecutados,
            ordenes: x.ordenesCreadas,
            valor: x.valorTotalMovido,
          };
        }),
      },
    };
  },
};

// ── El catálogo ──────────────────────────────────────────────────────────────

export const CATALOGO: Herramienta[] = [
  buscarProducto,
  consultarStock,
  sucursalPorCodigo,
  resumenInventario,
  consultarAlertas,
  consultarRecomendaciones,
  simularTraslados,
  simularReposicion,
  listarPendientes,
  consultarAuditoria,
];

const PORNOMBRE = new Map(CATALOGO.map((h) => [h.nombre, h]));

/** Busca una herramienta. Devuelve `undefined` si el modelo se la inventó. */
export const herramientaPorNombre = (nombre: string): Herramienta | undefined =>
  PORNOMBRE.get(nombre);

/** El catálogo en el formato que espera Ollama. */
export const catalogoParaModelo = () =>
  CATALOGO.map((h) => ({
    type: "function",
    function: { name: h.nombre, description: h.descripcion, parameters: h.parametros },
  }));
