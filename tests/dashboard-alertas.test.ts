import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Alertas por sucursal en el Dashboard (Bloque 1).
 *
 * ════════════════════════════════════════════════════════════════════════════
 * QUÉ SE ARREGLÓ
 * ════════════════════════════════════════════════════════════════════════════
 *
 * El Dashboard no llamaba a `/api/alertas`. El cliente miraba un tablero sin
 * una sola alerta y después el Agente de Inventarios le hablaba de decenas de
 * agotados y críticos. Los datos estaban servidos —con `countsByType`,
 * `impactByType`, `partial` y los totales reales— y ninguna pantalla los
 * mostraba.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * POR QUÉ SE EXTRAEN LAS FUNCIONES EN VEZ DE RENDERIZAR LA PÁGINA
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Este repositorio no tiene jsdom y añadir una dependencia queda fuera del
 * alcance. Una prueba que solo buscara cadenas en el HTML comprobaría que el
 * texto está escrito, no que la lógica decida bien: pasaría igual con un
 * `countsByType` mal leído o con un id interno colándose en una fila.
 *
 * Así que el Dashboard se escribió con la lógica en funciones PURAS, y esta
 * suite las EXTRAE del HTML y las EVALÚA. Lo que se prueba es el código que se
 * sirve, no una copia que podría quedarse atrás. Lo que toca el DOM se queda
 * fuera y se cubre con el checklist manual del informe.
 *
 * SIN RED, SIN BASE DE DATOS, SIN NAVEGADOR.
 */

const RAIZ = join(__dirname, "..");
const HTML = readFileSync(join(RAIZ, "dashboard_inventario.html"), "utf8");

/** El texto de una declaración `function nombre(...)`, por conteo de llaves. */
function declaracion(nombre: string): string {
  const inicio = HTML.indexOf("function " + nombre + "(");
  if (inicio < 0) throw new Error("no encuentro la función " + nombre);
  let i = HTML.indexOf("{", inicio);
  let nivel = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === "{") nivel++;
    else if (HTML[i] === "}") {
      nivel--;
      if (nivel === 0) return HTML.slice(inicio, i + 1);
    }
  }
  throw new Error("declaración sin cerrar: " + nombre);
}

/** La línea de una `var NOMBRE = ...;` de ámbito superior. */
function constante(nombre: string): string {
  const linea = HTML.split("\n").find((l) => l.trim().startsWith("var " + nombre + " ="));
  if (!linea) throw new Error("no encuentro la constante " + nombre);
  return linea.trim();
}

const PURAS = [
  "urlAlertas",
  "conteoDeTipo",
  "etiquetaDeImpacto",
  "importeDeTipo",
  "esTipoDeQuiebre",
  "frasePaginacion",
  "filaDeQuiebre",
  "textoDeSalud",
  "urlAgenteComercial",
  "clasificarFallo",
  "textoDeAviso",
];

const fn = new Function(
  constante("TIPOS_QUIEBRE") +
    "\n" +
    constante("RE_CODIGO_SEDE") +
    "\n" +
    constante("BASE_AGENTE_COMERCIAL") +
    "\n" +
    PURAS.map(declaracion).join("\n") +
    "\nreturn {" +
    PURAS.join(",") +
    "};",
)() as Record<string, (...a: any[]) => any>;

const {
  urlAlertas,
  conteoDeTipo,
  etiquetaDeImpacto,
  importeDeTipo,
  esTipoDeQuiebre,
  frasePaginacion,
  filaDeQuiebre,
  textoDeSalud,
  urlAgenteComercial,
  clasificarFallo,
  textoDeAviso,
} = fn;

const BASE = "http://127.0.0.1:3001";

/** Una fila tal como la devuelve el servidor, con TODO lo que trae de más. */
const FILA_SERVIDOR = {
  id: 4471,
  organizationId: "org-demo-inventario",
  clave: "STOCK_AGOTADO:producto=7786:sucursal=1",
  tipo: "STOCK_AGOTADO",
  severidad: "ALTA",
  estado: "NUEVA",
  productoId: 7786,
  sucursalId: 1,
  causaRaiz: "Sin unidades disponibles y con demanda sostenida las últimas 4 semanas.",
  accionSugerida: "Reponer desde la sede con mayor cobertura.",
  impactoEstimado: 14553.78,
  unidadesAfectadas: 1944,
  evidencia: { ventas28d: 311, coberturaDias: 0 },
  fechaDeteccion: "2026-10-08T12:00:00.000Z",
  actualizadaEn: "2026-10-08T12:00:00.000Z",
  resueltaEn: null,
  notas: null,
};

// ════════════════════════════════════════════════════════════════════════════
// 1. EL SELECTOR GLOBAL
// ════════════════════════════════════════════════════════════════════════════

describe("selector global de sucursal", () => {
  it("existe en la barra superior, con opción neutra", () => {
    expect(HTML).toContain('id="suc-global"');
    expect(HTML).toContain("Seleccione una sucursal");
    // Dentro del topbar, no perdido en una vista.
    const topbar = HTML.slice(HTML.indexOf('class="topbar"'), HTML.indexOf('class="content"'));
    expect(topbar).toContain('id="suc-global"');
  });

  it("reutiliza el mecanismo existente y no inventa un endpoint nuevo", () => {
    const decl = declaracion("montarSucursalGlobal");
    expect(decl).toContain("cargarSucursales()");
    // Ni una petición propia: la fuente de sucursales sigue siendo una sola.
    expect(decl).not.toContain("fetch(");
    expect(decl).not.toContain("/api/sucursales");
  });

  it("guarda el id interno en value y el código de negocio aparte", () => {
    const decl = declaracion("montarSucursalGlobal");
    expect(decl).toContain("'<option value=\"' + s.id +");
    expect(decl).toContain("data-codigo");
    // La etiqueta visible lleva código y nombre.
    expect(decl).toContain("s.codigo");
    expect(decl).toContain("s.nombre");
  });

  it("persiste en sessionStorage y en ningún otro sitio", () => {
    const decl = declaracion("cambiarSucursalGlobal") + declaracion("montarSucursalGlobal");
    expect(decl).toContain("sessionStorage");
    expect(decl).not.toContain("localStorage");
    expect(decl).not.toContain("document.cookie");
    expect(decl).not.toContain("location.search");
    expect(decl).not.toContain("history.");
    // La clave vive en sessionStorage, no en el backend.
    expect(constante("CLAVE_SUC_GLOBAL")).toContain("fc_suc_global");
  });

  it("una sede recordada que ya no existe vuelve al placeholder sin romper", () => {
    const decl = declaracion("montarSucursalGlobal");
    // Se valida contra la lista antes de aplicarla, y se limpia si no está.
    expect(decl).toContain("lista.some(");
    expect(decl).toContain("removeItem");
    expect(decl).toContain("pintarAlertasNeutral()");
  });

  it("CONTROL POSITIVO: sessionStorage se lee dentro de try/catch", () => {
    // En una pestaña con el almacenamiento bloqueado, el acceso LANZA. Sin el
    // try/catch la página entera se quedaría sin montar.
    const decl = declaracion("montarSucursalGlobal");
    const i = decl.indexOf("sessionStorage.getItem");
    expect(i).toBeGreaterThan(0);
    expect(decl.slice(Math.max(0, i - 80), i)).toContain("try");
  });

  it("cambiar de sede NO dispara ninguna escritura ni búsqueda", () => {
    const decl = declaracion("cambiarSucursalGlobal");
    for (const prohibido of [
      "/api/vender",
      "/api/stock/ajustar",
      "/api/compras",
      "/api/clientes",
      "buscarProductos(",
      "dashSearch(",
      "posVender",
      "method:'POST'",
      'method: "POST"',
      "PATCH",
    ]) {
      expect(decl, `cambiar de sede invoca ${prohibido}`).not.toContain(prohibido);
    }
    // Lo único que recarga son las alertas, que son de lectura.
    expect(decl).toContain("cargarAlertasDeSede()");
  });

  it("solo propaga al selector de BÚSQUEDA, no a los de escritura", () => {
    const decl = declaracion("cambiarSucursalGlobal");
    expect(decl).toContain("search-suc");
    // Éstos alimentan formularios que escriben: cambiarlos por detrás mandaría
    // una venta o un ajuste a una sede que nadie eligió ahí.
    for (const escritura of ["a-suc", "v-suc", "pos-suc", "compra-suc", "c-sucursal"]) {
      expect(decl, `propaga a ${escritura}, que alimenta una escritura`).not.toContain(escritura);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. SIN SELECCIÓN
// ════════════════════════════════════════════════════════════════════════════

describe("sin sucursal seleccionada", () => {
  it("no se puede construir una URL de alertas sin sede", () => {
    for (const vacio of [undefined, null, 0, "", NaN]) {
      expect(urlAlertas("http://x", vacio, null)).toBeNull();
      expect(urlAlertas("http://x", vacio, ["STOCK_AGOTADO"])).toBeNull();
    }
  });

  it("la carga se corta antes de pedir nada", () => {
    const decl = declaracion("cargarAlertasDeSede");
    const i = decl.indexOf("fetch(");
    const guarda = decl.indexOf("if (!sede)");
    expect(guarda).toBeGreaterThan(0);
    expect(guarda).toBeLessThan(i);
    // Y si la URL no se pudo construir, tampoco se llama.
    expect(decl).toContain("if (!urlConteos || !urlQuiebre)");
  });

  it("el estado neutral es el texto acordado, y no un cero", () => {
    expect(HTML).toContain("Selecciona una sucursal para ver alertas operativas.");
    const decl = declaracion("pintarAlertasNeutral");
    // Oculta el cuerpo: no deja contadores a la vista con valores viejos.
    expect(decl).toContain("'none'");
    expect(decl).not.toContain("textContent = '0'");
  });

  it("los contadores arrancan en guión, no en cero", () => {
    const bloque = HTML.slice(HTML.indexOf('id="alertas-bloque"'), HTML.indexOf('id="dash-search"'));
    for (const id of ["kpi-agotado", "kpi-critico", "kpi-exceso"]) {
      const i = bloque.indexOf('id="' + id + '"');
      expect(i).toBeGreaterThan(0);
      expect(bloque.slice(i, i + 40)).toContain("—");
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. CON SUCURSAL
// ════════════════════════════════════════════════════════════════════════════

describe("con sucursal seleccionada", () => {
  it("la URL lleva la sede y el filtro exacto de quiebre", () => {
    expect(urlAlertas("http://x", 7, null)).toBe("http://x/api/alertas?sucursalId=7");
    const u = urlAlertas("http://x", 7, ["STOCK_AGOTADO", "STOCK_CRITICO"]);
    expect(u).toContain("sucursalId=7");
    expect(decodeURIComponent(u)).toContain("tipos=STOCK_AGOTADO,STOCK_CRITICO");
  });

  it("el filtro de quiebre son EXACTAMENTE dos tipos", () => {
    const t = new Function(constante("TIPOS_QUIEBRE") + "return TIPOS_QUIEBRE;")();
    expect(t).toEqual(["STOCK_AGOTADO", "STOCK_CRITICO"]);
    expect(esTipoDeQuiebre("STOCK_AGOTADO")).toBe(true);
    expect(esTipoDeQuiebre("STOCK_CRITICO")).toBe(true);
    expect(esTipoDeQuiebre("STOCK_EXCESIVO")).toBe(false);
    expect(esTipoDeQuiebre("CLIENTE_INACTIVO")).toBe(false);
    expect(esTipoDeQuiebre("MARGEN_BAJO")).toBe(false);
  });

  it("los KPI salen de countsByType y no de las filas visibles", () => {
    const conteos = { STOCK_AGOTADO: 26, STOCK_CRITICO: 14, STOCK_EXCESIVO: 19 };
    expect(conteoDeTipo(conteos, "STOCK_AGOTADO")).toBe(26);
    expect(conteoDeTipo(conteos, "STOCK_CRITICO")).toBe(14);
    expect(conteoDeTipo(conteos, "STOCK_EXCESIVO")).toBe(19);
    // El pintado lee countsByType, nunca `data.length`.
    const decl = declaracion("pintarAlertas");
    expect(decl).toContain("countsByType");
    expect(decl).toContain("conteoDeTipo(");
    expect(decl).not.toContain("data.length");
  });

  it("un tipo ausente de countsByType vale CERO, que es un dato real", () => {
    // El servidor sólo emite los tipos presentes: `groupBy` no devuelve grupos
    // sin filas. Un ausente significa "ninguna", no "no se sabe".
    expect(conteoDeTipo({ STOCK_AGOTADO: 3 }, "STOCK_CRITICO")).toBe(0);
    expect(conteoDeTipo({}, "STOCK_EXCESIVO")).toBe(0);
    // Pero sin objeto no se sabe nada, y eso no es cero.
    expect(conteoDeTipo(undefined, "STOCK_AGOTADO")).toBeNull();
    expect(conteoDeTipo(null, "STOCK_AGOTADO")).toBeNull();
  });

  it("se hacen DOS peticiones: una para conteos y otra para la tabla", () => {
    // Con el filtro puesto, STOCK_EXCESIVO no saldría en countsByType y su
    // contador diría cero habiendo decenas.
    const decl = declaracion("cargarAlertasDeSede");
    expect(decl).toContain("urlAlertas(API, sede.id, null)");
    expect(decl).toContain("urlAlertas(API, sede.id, TIPOS_QUIEBRE)");
  });

  it("si cualquiera de las dos respuestas no es ok, es error y no datos a medias", () => {
    expect(declaracion("cargarAlertasDeSede")).toContain("!res[0].ok || !res[1].ok");
  });

  it("las etiquetas de importe distinguen margen de capital, y siempre estiman", () => {
    expect(etiquetaDeImpacto("STOCK_AGOTADO")).toBe("margen en riesgo estimado");
    expect(etiquetaDeImpacto("STOCK_CRITICO")).toBe("margen en riesgo estimado");
    expect(etiquetaDeImpacto("STOCK_EXCESIVO")).toBe("capital inmovilizado estimado");
    expect(etiquetaDeImpacto("MARGEN_BAJO")).toBe("impacto estimado");
    for (const t of ["STOCK_AGOTADO", "STOCK_EXCESIVO", "OTRO"]) {
      expect(etiquetaDeImpacto(t)).toContain("estimado");
    }
  });

  it("nunca se llama a un tipo el más grave", () => {
    // Ordenar por impacto económico y llamarlo "lo más grave" fue un error real:
    // 19 sobrestocks caros tapaban 26 agotados.
    for (const frase of ["más grave", "mas grave", "más graves", "mas graves", "más crítico de todo"]) {
      expect(HTML.toLowerCase()).not.toContain(frase.toLowerCase());
    }
  });

  it("un importe ausente no se inventa en cero", () => {
    expect(importeDeTipo({ STOCK_AGOTADO: 100 }, "STOCK_CRITICO")).toBeNull();
    expect(importeDeTipo(undefined, "STOCK_AGOTADO")).toBeNull();
    expect(importeDeTipo({ STOCK_AGOTADO: -1 }, "STOCK_AGOTADO")).toBeNull();
    expect(importeDeTipo({ STOCK_AGOTADO: "100" }, "STOCK_AGOTADO")).toBeNull();
    expect(importeDeTipo({ STOCK_AGOTADO: 0 }, "STOCK_AGOTADO")).toBe(0);
  });

  it("CLIENTE_INACTIVO no es un KPI de inventario", () => {
    const bloque = HTML.slice(HTML.indexOf('id="alertas-bloque"'), HTML.indexOf('id="dash-search"'));
    expect(bloque).not.toContain("CLIENTE_INACTIVO");
    expect(bloque).not.toContain("Cliente inactivo");
    expect(declaracion("pintarAlertas")).not.toContain("CLIENTE_INACTIVO");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. LA TABLA DE QUIEBRE
// ════════════════════════════════════════════════════════════════════════════

describe("tabla de agotados y riesgo de quiebre", () => {
  it("acepta agotado y crítico", () => {
    expect(filaDeQuiebre({ ...FILA_SERVIDOR, tipo: "STOCK_AGOTADO" })).not.toBeNull();
    expect(filaDeQuiebre({ ...FILA_SERVIDOR, tipo: "STOCK_CRITICO" })).not.toBeNull();
  });

  it("DESCARTA sobrestock, cliente inactivo y cualquier otro tipo", () => {
    for (const tipo of [
      "STOCK_EXCESIVO",
      "CLIENTE_INACTIVO",
      "VENTAS_EN_CAIDA",
      "MARGEN_BAJO",
      "RESERVA_ESTANCADA",
      "CUARENTENA_PROLONGADA",
    ]) {
      expect(filaDeQuiebre({ ...FILA_SERVIDOR, tipo }), tipo).toBeNull();
    }
  });

  it("no devuelve NINGÚN identificador interno", () => {
    const f = filaDeQuiebre(FILA_SERVIDOR)!;
    for (const prohibido of [
      "id",
      "organizationId",
      "clave",
      "productoId",
      "sucursalId",
      "clienteId",
      "evidencia",
      "notas",
      "fechaDeteccion",
      "actualizadaEn",
      "resueltaEn",
    ]) {
      expect(Object.keys(f), `la fila expone ${prohibido}`).not.toContain(prohibido);
    }
  });

  it("CONTROL POSITIVO: la fila del servidor SÍ los traía", () => {
    // Si el fixture no los tuviera, la prueba de arriba no probaría nada.
    const crudo = Object.keys(FILA_SERVIDOR);
    for (const p of ["id", "organizationId", "clave", "productoId", "sucursalId", "evidencia"]) {
      expect(crudo).toContain(p);
    }
    const serializado = JSON.stringify(filaDeQuiebre(FILA_SERVIDOR));
    expect(serializado).not.toContain("org-demo-inventario");
    expect(serializado).not.toContain("4471");
    expect(serializado).not.toContain("7786");
    expect(serializado).not.toContain("ventas28d");
  });

  it("es lista BLANCA: las claves son exactamente las acordadas", () => {
    // Una lista negra dejaría pasar el siguiente campo que alguien añada al
    // modelo. Se fija el conjunto completo.
    expect(Object.keys(filaDeQuiebre(FILA_SERVIDOR)!).sort()).toEqual([
      "accionSugerida",
      "causaRaiz",
      "estado",
      "impactoEstimado",
      "severidad",
      "tipo",
      "unidadesAfectadas",
    ]);
  });

  it("un campo añadido al modelo NO se filtra solo", () => {
    const conExtra = { ...FILA_SERVIDOR, costoInternoProveedor: 999, tokenDeAlgo: "secreto" };
    const f = filaDeQuiebre(conExtra)!;
    expect(Object.keys(f)).not.toContain("costoInternoProveedor");
    expect(Object.keys(f)).not.toContain("tokenDeAlgo");
    expect(JSON.stringify(f)).not.toContain("secreto");
  });

  it("no inventa SKU ni nombre de producto, porque no bajan", () => {
    // La consulta del servidor no incluye la relación `producto`: sólo hay
    // `productoId`. Enseñarlo sería mostrar un id disfrazado de dato.
    const f = filaDeQuiebre(FILA_SERVIDOR)!;
    expect(Object.keys(f)).not.toContain("sku");
    expect(Object.keys(f)).not.toContain("nombre");
    expect(Object.keys(f)).not.toContain("producto");
  });

  it("no lanza con nada", () => {
    for (const malo of [undefined, null, 0, "x", [], {}, { tipo: 123 }]) {
      expect(() => filaDeQuiebre(malo)).not.toThrow();
    }
    expect(filaDeQuiebre({})).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. PAGINACIÓN HONESTA
// ════════════════════════════════════════════════════════════════════════════

describe("paginación honesta", () => {
  it("con partial=true dice lo mostrado Y el total", () => {
    const f = frasePaginacion({ rowsCount: 20, totalCount: 40, partial: true });
    expect(f).toBe("Se muestran 20 de 40 alertas de riesgo de quiebre.");
  });

  it("con partial=false NO insinúa que haya más", () => {
    const f = frasePaginacion({ rowsCount: 7, totalCount: 7, partial: false });
    expect(f).toBe("7 alertas de riesgo de quiebre.");
    expect(f).not.toContain("de 7 alertas");
    expect(f).not.toContain("Se muestran");
  });

  it("la cantidad visible es rowsCount, nunca totalCount", () => {
    // Enseñar el total como si fuera lo mostrado es el mismo defecto que decía
    // "hay 20 alertas" habiendo 66.
    const f = frasePaginacion({ rowsCount: 20, totalCount: 40, partial: true });
    expect(f.indexOf("20")).toBeLessThan(f.indexOf("40"));
    const g = frasePaginacion({ rowsCount: 5, totalCount: 99, partial: false });
    expect(g).toContain("5");
    expect(g).not.toContain("99");
  });

  it("singular y plural", () => {
    expect(frasePaginacion({ rowsCount: 1, totalCount: 1, partial: false })).toBe(
      "1 alerta de riesgo de quiebre.",
    );
    expect(frasePaginacion({ rowsCount: 2, totalCount: 2, partial: false })).toContain("2 alertas");
  });

  it("sin filas no dice nada: el mensaje de vacío lo cubre", () => {
    expect(frasePaginacion({ rowsCount: 0, totalCount: 0, partial: false })).toBe("");
  });

  it("datos incompletos no producen una frase inventada", () => {
    expect(frasePaginacion(undefined)).toBe("");
    expect(frasePaginacion({})).toBe("");
    expect(frasePaginacion({ totalCount: 40, partial: true })).toBe("");
  });

  it("el mensaje de vacío es el acordado", () => {
    expect(HTML).toContain("No hay alertas de agotado o stock crítico para esta sucursal.");
  });

  it("no se compacta a cinco ejemplos: esa regla es del modelo", () => {
    // El Dashboard enseña la página COMPLETA que recibe. Recortar aquí dejaría
    // una frase de paginación que no cuadra con lo que se ve.
    const decl = declaracion("pintarAlertas");
    expect(decl).not.toContain(".slice(0, 5)");
    expect(decl).not.toContain(".slice(0,5)");
  });

  it("no se construye nada de lo que queda para después", () => {
    const bloque = HTML.slice(HTML.indexOf('id="alertas-bloque"'), HTML.indexOf('id="dash-search"'));
    for (const prohibido of ["Cargar más", "Cargar mas", "Ordenar por", "Reponer ahora", "Aprobar"]) {
      expect(bloque, `la tabla incluye "${prohibido}"`).not.toContain(prohibido);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 6. HEALTHCHECK HONESTO
// ════════════════════════════════════════════════════════════════════════════

describe("healthcheck honesto", () => {
  it("éxito dice Conectado, fallo dice Sin conexión", () => {
    expect(textoDeSalud(true)).toBe("Conectado");
    expect(textoDeSalud(false)).toBe("Sin conexión");
  });

  it("un 503 con JSON válido ya NO dice Conectado", () => {
    // `/health` responde 503 y un JSON perfectamente parseable cuando Postgres
    // no contesta. Antes la promesa resolvía y el indicador mentía.
    const decl = declaracion("checkHealth");
    expect(decl).toContain("if (!r.ok) throw");
    const iOk = decl.indexOf("if (!r.ok)");
    const iTexto = decl.indexOf("textoDeSalud(true)");
    expect(iOk).toBeGreaterThan(0);
    expect(iOk).toBeLessThan(iTexto);
  });

  it("el error de red sigue cayendo en Sin conexión", () => {
    const decl = declaracion("checkHealth");
    expect(decl).toContain("catch");
    expect(decl).toContain("textoDeSalud(false)");
  });

  it("no cambia el endpoint ni su contrato", () => {
    expect(declaracion("checkHealth")).toContain("API + '/health'");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 7. SEGURIDAD DE LA INTERFAZ
// ════════════════════════════════════════════════════════════════════════════

describe("seguridad de la interfaz", () => {
  it("el error de alertas no enseña URL, estado ni texto crudo", () => {
    const decl = declaracion("pintarAlertasError");
    expect(decl).toContain("No fue posible cargar las alertas de esta sucursal.");
    for (const fuga of ["err.message", "e.message", "r.status", "url", "API +", "stack"]) {
      expect(decl, `el error expone ${fuga}`).not.toContain(fuga);
    }
  });

  it("el bloque de alertas conserva la autorización existente", () => {
    expect(declaracion("cargarAlertasDeSede")).toContain("authHeaders()");
  });

  it("el Dashboard NUNCA habla con el Agente comercial ni con Anthropic", () => {
    // Desde el Bloque 2 hay un ENLACE a la pantalla comercial, que es
    // navegación. Lo que sigue prohibido es llamar a sus APIs desde aquí: eso
    // crearía conversaciones y gasto sin que nadie lo pidiera.
    for (const prohibido of [
      "anthropic",
      "api.anthropic.com",
      "/conversations",
      "/messages",
      "generate-with-tools",
    ]) {
      expect(HTML.toLowerCase(), `el Dashboard llama a ${prohibido}`).not.toContain(
        prohibido.toLowerCase(),
      );
    }
  });

  it("el id interno de sucursal no se pinta en pantalla", () => {
    // Lo que se enseña es el código de negocio.
    const decl = declaracion("pintarAlertas");
    expect(decl).toContain("sede.codigo");
    expect(decl).not.toContain("sede.id");
  });

  it("todo lo que viene del servidor se escapa", () => {
    const decl = declaracion("pintarAlertas");
    for (const campo of ["f.tipo", "f.causaRaiz", "f.accionSugerida"]) {
      expect(decl, `${campo} se pinta sin escapar`).toContain("esc(" + campo + ")");
    }
  });

  it("la nota de revisión humana está junto al panel", () => {
    expect(HTML).toContain("Datos operativos por sucursal. Las recomendaciones requieren revisión humana.");
    expect(HTML).toContain("propuesta, requiere revisión");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 8. REGRESIÓN
// ════════════════════════════════════════════════════════════════════════════

describe("regresión: lo que ya existía sigue igual", () => {
  it("las vistas conservan sus endpoints", () => {
    for (const ep of [
      "/api/ventas?limit=20",
      "/api/clientes",
      "/api/proveedores",
      "/api/compras",
      "/api/reportes/inventario",
      "/api/reportes/clientes",
      "/api/stock/ajustar",
      "/api/vender",
      "/api/ventas/pos",
      "/api/sucursales",
      "/api/usuarios",
      "/api/auth/login",
      "/api/config",
      "/api/buscar",
    ]) {
      expect(HTML, `desapareció ${ep}`).toContain(ep);
    }
  });

  it("el asistente local sigue existiendo: sólo cambia la etiqueta", () => {
    expect(HTML).toContain("/api/agente");
    expect(HTML).toContain("agentePreguntar()");
    expect(HTML).toContain("showPage('agente')");
    expect(HTML).toContain("Asistente local (desarrollo)");
  });

  it("los seis selectores de vista siguen en su sitio", () => {
    for (const id of ["search-suc", "a-suc", "v-suc", "pos-suc", "compra-suc", "c-sucursal"]) {
      expect(HTML, `falta el selector ${id}`).toContain(id);
    }
  });

  it("fillSucursales sigue rellenando los de siempre", () => {
    for (const id of ["search-suc", "v-suc", "a-suc", "c-sucursal"]) {
      expect(HTML).toContain("fillSucursales('" + id + "'");
    }
  });

  it("el arranque no dispara ninguna escritura", () => {
    const cola = HTML.slice(HTML.lastIndexOf("loadMetrics();"));
    for (const prohibido of ["/api/vender", "/api/stock/ajustar", "method:'POST'", "method: 'POST'"]) {
      expect(cola, `el arranque invoca ${prohibido}`).not.toContain(prohibido);
    }
  });

  it("sigue siendo un solo archivo sin build de frontend", () => {
    expect(HTML).not.toContain("<script src=");
    expect(HTML).not.toContain("import(");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 9. PUENTE AL AGENTE COMERCIAL (Bloque 2)
// ════════════════════════════════════════════════════════════════════════════

describe("botón Analizar con IA", () => {
  it("existe, es visible y no está escondido tras el estado vacío", () => {
    expect(HTML).toContain("Analizar con IA");
    expect(HTML).toContain("analizarConIA()");
    // La barra va FUERA de `alertas-cuerpo`, que se oculta sin sucursal: el
    // botón tiene que seguir disponible para una pregunta general.
    const cuerpo = HTML.indexOf('id="alertas-cuerpo"');
    const finCuerpo = HTML.indexOf('class="ia-barra"');
    const bloque = HTML.indexOf('id="alertas-bloque"');
    expect(bloque).toBeLessThan(cuerpo);
    expect(cuerpo).toBeLessThan(finCuerpo);
    const trozo = HTML.slice(cuerpo, finCuerpo);
    // Entre el cuerpo y la barra tiene que haberse cerrado el cuerpo.
    expect(trozo).toContain("</table>");
  });

  it("el texto de apoyo está, y no menciona nada técnico", () => {
    expect(HTML).toContain("Abre el análisis de inventario con la sucursal seleccionada.");
    expect(HTML).toContain(
      "Analiza datos y propone acciones para revisión humana; no ejecuta movimientos.",
    );
    const barra = HTML.slice(HTML.indexOf('class="ia-barra"'), HTML.indexOf('class="ia-barra"') + 700);
    for (const tecnico of [
      "Anthropic",
      "Claude",
      "proveedor",
      "API",
      "token",
      "modelo local",
      "3001",
      "http",
      "puerto",
    ]) {
      expect(barra, `el texto visible menciona ${tecnico}`).not.toContain(tecnico);
    }
  });

  it("la nota de alcance aparece UNA sola vez", () => {
    const n = HTML.split("no ejecuta movimientos").length - 1;
    expect(n).toBe(1);
  });

  it("con código válido construye el fragmento, sin query string", () => {
    const u = urlAgenteComercial(BASE, "BOG-01");
    expect(u).toBe("http://127.0.0.1:3001/inventario/agente#sede=BOG-01");
    expect(u).toContain("/inventario/agente#sede=");
    expect(u).not.toContain("?");
  });

  it("acepta las formas reales de código y rechaza el resto", () => {
    for (const bueno of ["BOG-01", "MED-02", "PAST-01", "CAL-123", "CA-01"]) {
      expect(urlAgenteComercial(BASE, bueno), bueno).toContain("#sede=" + bueno);
    }
    for (const malo of [
      "bog-01",
      "B-01",
      "BOGOTA-01",
      "BOG-1",
      "BOG-0001",
      "BOG01",
      "BOG-01 ",
      " BOG-01",
      "BOG-01;DROP",
      "<script>",
      "../../etc",
      "1",
      "",
      "BOG-01#x",
      "BOG-01&a=b",
    ]) {
      const u = urlAgenteComercial(BASE, malo);
      expect(u, `aceptó "${malo}"`).toBe("http://127.0.0.1:3001/inventario/agente");
      expect(u).not.toContain("#");
    }
  });

  it("sin código abre la ruta limpia, sin fragmento", () => {
    for (const vacio of [null, undefined, "", 0, 7, {}, []]) {
      expect(urlAgenteComercial(BASE, vacio)).toBe("http://127.0.0.1:3001/inventario/agente");
    }
  });

  it("nunca lanza", () => {
    for (const malo of [null, undefined, 0, {}, [], NaN, true]) {
      expect(() => urlAgenteComercial(BASE, malo)).not.toThrow();
    }
  });

  it("usa encodeURIComponent", () => {
    expect(declaracion("urlAgenteComercial")).toContain("encodeURIComponent(codigo)");
  });

  it("usa data-codigo y NUNCA el id interno", () => {
    const decl = declaracion("analizarConIA");
    expect(decl).toContain("sede.codigo");
    expect(decl, "el enlace lleva el id interno").not.toContain("sede.id");
    expect(decl).not.toContain("value");
    // `sucursalGlobal()` es quien lee `data-codigo`.
    expect(declaracion("sucursalGlobal")).toContain("data-codigo");
  });

  it("abre pestaña nueva con noopener", () => {
    const decl = declaracion("analizarConIA");
    expect(decl).toContain("window.open(");
    expect(decl).toContain("'_blank'");
    // Sin noopener, la pestaña nueva podría manipular esta por window.opener.
    expect(decl).toContain("noopener");
  });

  it("el clic NO llama a ninguna API ni envía nada", () => {
    const decl = declaracion("analizarConIA") + declaracion("urlAgenteComercial");
    for (const prohibido of [
      "fetch",
      "enviar(",
      "/conversations",
      "/messages",
      "XMLHttpRequest",
      "navigator.sendBeacon",
      "method:",
    ]) {
      expect(decl, `el clic invoca ${prohibido}`).not.toContain(prohibido);
    }
  });

  it("NADA sensible viaja en el enlace", () => {
    const decl = declaracion("analizarConIA") + declaracion("urlAgenteComercial");
    for (const secreto of [
      "fc_token",
      "app_session",
      "organizationId",
      "tenantId",
      "sucursalId",
      "userId",
      "email",
      "authHeaders",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "Authorization",
      "Bearer",
    ]) {
      expect(decl, `el enlace incluye ${secreto}`).not.toContain(secreto);
    }
  });

  it("CONTROL POSITIVO: un código válido sí produce fragmento", () => {
    // Si el patrón rechazara todo, las pruebas de arriba pasarían vacías.
    expect(urlAgenteComercial(BASE, "BOG-01")).toContain("#sede=");
    expect(urlAgenteComercial(BASE, "BOG-01")).not.toBe(
      "http://127.0.0.1:3001/inventario/agente",
    );
  });

  it("no se usa iframe, postMessage ni CORS", () => {
    for (const prohibido of ["<iframe", "postMessage", "mode:'cors'", 'mode: "cors"', "credentials:"]) {
      expect(HTML, `el Dashboard usa ${prohibido}`).not.toContain(prohibido);
    }
  });

  it("el patrón se escribe sin barra invertida, igual que en el destino", () => {
    // El HTML de destino se genera desde una plantilla de JavaScript, donde una
    // barra invertida suelta se pierde al interpolar. Los dos patrones se
    // escriben con [0-9] para que no divergan en silencio.
    const re = constante("RE_CODIGO_SEDE");
    expect(re).toContain("[0-9]{2,3}");
    expect(re).not.toContain("\\d");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 10. CLASIFICACIÓN DE FALLOS Y AVISO GLOBAL
// ════════════════════════════════════════════════════════════════════════════
//
// El Dashboard abría con una franja rosada que decía "No se pudieron cargar las
// sucursales. Comprueba que la API responde." mientras el indicador decía
// "Conectado". Las dos cosas eran ciertas y el mensaje era falso: la API
// respondía 200 en salud y 401 correcto en las rutas protegidas. Lo que faltaba
// era la sesión, y el aviso mandaba a depurar la red.

describe("clasificación de fallos", () => {
  it("401 y 403 son falta de SESIÓN", () => {
    expect(clasificarFallo(401, false)).toBe("sesion");
    expect(clasificarFallo(403, false)).toBe("sesion");
  });

  it("sin respuesta es falta de SERVICIO", () => {
    // `estado` 0 o nulo = `fetch` lanzó: no hubo ni respuesta.
    for (const sin of [0, null, undefined, NaN]) {
      expect(clasificarFallo(sin, false), String(sin)).toBe("servicio");
    }
  });

  it("500, 502 y 503 son fallo de PANEL, no del sistema", () => {
    for (const e of [500, 502, 503, 504]) {
      expect(clasificarFallo(e, false), String(e)).toBe("panel");
    }
  });

  it("un 4xx que no es de sesión también se queda en su PANEL", () => {
    // Un 400 por un parámetro mal puesto no es "no hay conexión".
    for (const e of [400, 404, 409, 422, 429]) {
      expect(clasificarFallo(e, false), String(e)).toBe("panel");
    }
  });

  it("2xx vacío es VACÍO, nunca una caída", () => {
    expect(clasificarFallo(200, true)).toBe("vacio");
    expect(clasificarFallo(204, true)).toBe("vacio");
  });

  it("2xx con datos es LIMPIO", () => {
    expect(clasificarFallo(200, false)).toBe("limpio");
    expect(clasificarFallo(201, false)).toBe("limpio");
  });

  it("CONTROL POSITIVO: 200 con datos no es ninguna de las otras cuatro", () => {
    const c = clasificarFallo(200, false);
    expect(c).not.toBe("sesion");
    expect(c).not.toBe("servicio");
    expect(c).not.toBe("panel");
    expect(c).not.toBe("vacio");
  });

  it("CONTROL POSITIVO: la función devuelve clases DISTINTAS", () => {
    // Si devolviera siempre lo mismo, todas las pruebas de arriba pasarían con
    // una implementación constante. Se afirma que las cinco son alcanzables.
    const vistas = new Set([
      clasificarFallo(401, false),
      clasificarFallo(0, false),
      clasificarFallo(500, false),
      clasificarFallo(200, true),
      clasificarFallo(200, false),
    ]);
    expect(vistas.size).toBe(5);
  });

  it("nunca lanza, con cualquier entrada", () => {
    for (const e of [undefined, null, "401", {}, [], -1, 999, 1.5, true]) {
      expect(() => clasificarFallo(e, false)).not.toThrow();
      expect(typeof clasificarFallo(e, true)).toBe("string");
    }
  });
});

describe("textos que ve una persona", () => {
  it("son exactamente los acordados", () => {
    expect(textoDeAviso("sesion")).toBe("Inicia sesión para ver los datos de tu organización.");
    expect(textoDeAviso("servicio")).toBe(
      "No hay conexión con el servicio. Vuelve a intentarlo en unos minutos.",
    );
    expect(textoDeAviso("panel")).toBe("Esta información no está disponible ahora mismo.");
    expect(textoDeAviso("vacio")).toBe("Sin datos para mostrar.");
    expect(textoDeAviso("limpio")).toBe("");
  });

  it("NINGUNO menciona nada técnico", () => {
    for (const clase of ["sesion", "servicio", "panel", "vacio", "limpio"]) {
      const t = textoDeAviso(clase).toLowerCase();
      for (const tecnico of [
        "api",
        "401",
        "403",
        "500",
        "token",
        "servidor",
        "url",
        "http",
        "puerto",
        "endpoint",
        "stack",
        "json",
        "fetch",
        "backend",
      ]) {
        expect(t, `"${clase}" menciona ${tecnico}`).not.toContain(tecnico);
      }
    }
  });

  it("el de sesión NO culpa a la conectividad", () => {
    const t = textoDeAviso("sesion").toLowerCase();
    for (const culpa of ["conexión", "conexion", "responde", "disponible", "red", "servicio"]) {
      expect(t, `el texto de sesión dice "${culpa}"`).not.toContain(culpa);
    }
  });

  it("el mensaje engañoso ya no existe en el Dashboard", () => {
    expect(HTML).not.toContain("Comprueba que la API responde");
    expect(HTML).not.toContain("No se pudieron cargar las sucursales.");
  });

  it("los textos de vacío son los acordados y se distinguen de una caída", () => {
    expect(HTML).toContain("No hay sucursales configuradas todavía.");
    expect(HTML).toContain("Sin datos para mostrar.");
    // Los dos de alertas del Bloque 1 siguen intactos.
    expect(HTML).toContain("Selecciona una sucursal para ver alertas operativas.");
    expect(HTML).toContain("No hay alertas de agotado o stock crítico para esta sucursal.");
  });
});

describe("la franja global", () => {
  it("solo admite las dos clases globales", () => {
    const decl = declaracion("marcarAvisoGlobal");
    expect(decl).toContain("'sesion'");
    expect(decl).toContain("'servicio'");
    // Un 'panel' o un 'vacio' que llegue aquí se descarta.
    expect(decl).toMatch(/return;/);
  });

  it("la forma de sesión es neutra y la de servicio es roja", () => {
    expect(HTML).toContain(".aviso-global.aviso-sesion");
    expect(HTML).toContain(".aviso-global.aviso-servicio");
    const sesion = HTML.slice(
      HTML.indexOf(".aviso-global.aviso-sesion"),
      HTML.indexOf(".aviso-global.aviso-servicio"),
    );
    expect(sesion.length).toBeGreaterThan(40);
    // Nada de rosa ni rojo en la de sesión: no es una avería.
    expect(sesion).not.toContain("#fbeceb");
    expect(sesion).not.toContain("#A32D2D");
  });

  it("sesión ofrece Iniciar sesión y usa el login que ya existía", () => {
    const decl = declaracion("pintarAvisoGlobal");
    expect(decl).toContain("Iniciar sesión");
    expect(decl).toContain("irAlLogin");
    const login = declaracion("irAlLogin");
    // El mecanismo existente: la pestaña Usuarios, que contiene doLogin().
    expect(login).toContain("usuarios");
    expect(login).toContain(".click()");
    // Ni ruta nueva, ni credenciales, ni entrar solo, ni token en la URL.
    for (const prohibido of ["/api/auth/login", "password", "fc_token", "location.href", "fetch"]) {
      expect(login, `irAlLogin usa ${prohibido}`).not.toContain(prohibido);
    }
  });

  it("servicio ofrece Reintentar", () => {
    const decl = declaracion("pintarAvisoGlobal");
    expect(decl).toContain("Reintentar");
    expect(decl).toContain("reintentarLecturas");
  });

  it("el reintento SOLO lee: ni ventas, ni ajustes, ni compras", () => {
    const decl = declaracion("reintentarLecturas");
    for (const escritura of [
      "/api/vender",
      "/api/stock/ajustar",
      "/api/compras",
      "method:'POST'",
      "PATCH",
      "DELETE",
    ]) {
      expect(decl, `el reintento invoca ${escritura}`).not.toContain(escritura);
    }
    // Y no habla con el Agente comercial.
    expect(decl).not.toContain("/conversations");
    expect(decl).not.toContain("analizarConIA");
  });

  it("el reintento vacía la caché para preguntar de verdad", () => {
    const decl = declaracion("reintentarLecturas");
    expect(decl).toContain("SUCURSALES = null");
    expect(decl).toContain("sucursalesEnVuelo = null");
    expect(decl).toContain("loadMetrics()");
    expect(decl).toContain("montarSucursalGlobal()");
  });

  it("un fallo de PANEL no escribe en el elemento global", () => {
    // `fillSucursales` era quien lo hacía, cuatro veces, una por selector.
    const decl = declaracion("fillSucursales");
    expect(decl).not.toContain("sucursales-aviso");
    expect(decl).not.toContain("style.display='block'");
    // El aviso de los indicadores vive en su propio elemento.
    expect(HTML).toContain('id="metrics-aviso"');
    expect(declaracion("loadMetrics")).toContain("metrics-aviso");
  });

  it("una lectura protegida correcta APAGA la franja", () => {
    expect(declaracion("loadMetrics")).toContain("limpiarAvisoGlobal()");
    expect(declaracion("cargarSucursales")).toContain("limpiarAvisoGlobal()");
    expect(declaracion("limpiarAvisoGlobal")).toContain("avisoGlobalClase = null");
  });

  it("la salud apaga SOLO 'servicio', nunca 'sesion'", () => {
    // Un /health en 200 no dice nada sobre si hay sesión. Apagar la franja
    // entera ahí sería volver a "Conectado" con la pantalla vacía.
    expect(declaracion("limpiarAvisoDeServicio")).toContain("'servicio'");
    const salud = declaracion("checkHealth");
    expect(salud).toContain("limpiarAvisoDeServicio()");
    expect(salud, "la salud apaga la franja de sesión").not.toContain("limpiarAvisoGlobal()");
    expect(salud).toContain("marcarAvisoGlobal('servicio')");
  });

  it("oculta la franja cuando no hay nada que decir", () => {
    const decl = declaracion("pintarAvisoGlobal");
    expect(decl).toContain("'none'");
    expect(decl).toContain("if (!avisoGlobalClase)");
  });
});

describe("lectura segura", () => {
  it("leer() comprueba r.ok antes de interpretar nada", () => {
    const decl = declaracion("leer");
    const iOk = decl.indexOf("if (!r.ok)");
    const iJson = decl.indexOf("r.json()");
    expect(iOk).toBeGreaterThan(0);
    expect(iOk).toBeLessThan(iJson);
  });

  it("leer() devuelve datos:null en todas las salidas de fallo", () => {
    // Así no hay forma de leer un campo de un cuerpo de error por descuido.
    const decl = declaracion("leer");
    const conNull = (decl.match(/datos: null/g) || []).length;
    expect(conNull).toBeGreaterThanOrEqual(3);
  });

  it("leer() nunca lanza: red y JSON van en try/catch", () => {
    const decl = declaracion("leer");
    expect((decl.match(/try \{/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(decl).toContain("catch (e)");
  });

  it("leer() NO devuelve ni guarda el cuerpo del error del backend", () => {
    const decl = declaracion("leer");
    for (const fuga of ["e.message", "err.message", "datos.error", "d.error", "r.statusText"]) {
      expect(decl, `leer() expone ${fuga}`).not.toContain(fuga);
    }
  });

  it("leer() conserva el mecanismo de autorización existente", () => {
    expect(declaracion("leer")).toContain("authHeaders()");
  });

  it("cargarSucursales() y loadMetrics() usan leer(), no fetch pelado", () => {
    for (const nombre of ["cargarSucursales", "loadMetrics"]) {
      const decl = declaracion(nombre);
      expect(decl, `${nombre} sigue usando fetch directo`).not.toContain("fetch(");
      expect(decl).toContain("leer(");
    }
  });

  it("un 401 ya NO puede convertirse en TypeError", () => {
    // Antes: `d.total.toLocaleString()` y `d.resumenHoy.cantidad` sobre un
    // cuerpo de error. Ahora el campo solo se toca con la clase 'limpio'.
    const decl = declaracion("loadMetrics");
    const iGuarda = decl.indexOf("total.clase === 'limpio'");
    const iTotal = decl.indexOf("total.datos.total");
    expect(iGuarda).toBeGreaterThan(0);
    expect(iGuarda).toBeLessThan(iTotal);
    // El campo que se PINTA va después del guard. Ojo: `d.resumenHoy.cantidad`
    // aparece dos veces —también en el predicado de "vacío", que corre antes—,
    // así que se mide la lectura de render, que es la única con `fmt(`.
    const iGuarda2 = decl.indexOf("ventas.clase === 'limpio'");
    const iPintado = decl.indexOf("fmt(d.resumenHoy.cantidad)");
    expect(iGuarda2).toBeGreaterThan(0);
    expect(iPintado).toBeGreaterThan(0);
    expect(iGuarda2).toBeLessThan(iPintado);
    // Y el predicado que corre antes es seguro por sí mismo: comprueba que el
    // objeto existe antes de bajar a su campo.
    expect(decl).toContain("!d.resumenHoy ||");
  });

  it("ninguna carga inicial escribe", () => {
    const inicial =
      declaracion("loadMetrics") +
      declaracion("cargarSucursales") +
      declaracion("montarSucursalGlobal") +
      declaracion("cargarAlertasDeSede");
    for (const escritura of [
      "/api/vender",
      "/api/stock/ajustar",
      "method:'POST'",
      "PATCH",
      "DELETE",
    ]) {
      expect(inicial, `una carga inicial invoca ${escritura}`).not.toContain(escritura);
    }
  });
});

describe("regresión de los bloques 1 y 2 tras el cambio", () => {
  it("el selector global y sessionStorage siguen", () => {
    expect(HTML).toContain('id="suc-global"');
    expect(constante("CLAVE_SUC_GLOBAL")).toContain("fc_suc_global");
    expect(declaracion("montarSucursalGlobal")).toContain("sessionStorage");
  });

  it("los KPI de alertas siguen usando countsByType", () => {
    expect(declaracion("pintarAlertas")).toContain("countsByType");
    expect(declaracion("pintarAlertas")).not.toContain("data.length");
  });

  it("la tabla de quiebre sigue siendo solo agotado y crítico", () => {
    const t = new Function(constante("TIPOS_QUIEBRE") + "return TIPOS_QUIEBRE;")();
    expect(t).toEqual(["STOCK_AGOTADO", "STOCK_CRITICO"]);
    expect(filaDeQuiebre({ ...FILA_SERVIDOR, tipo: "STOCK_EXCESIVO" })).toBeNull();
  });

  it("Analizar con IA y la navegación por fragmento siguen", () => {
    expect(HTML).toContain("Analizar con IA");
    expect(urlAgenteComercial(BASE, "BOG-01")).toBe(
      "http://127.0.0.1:3001/inventario/agente#sede=BOG-01",
    );
  });

  it("los formularios de escritura siguen sin cambiar de sede solos", () => {
    const decl = declaracion("cambiarSucursalGlobal");
    for (const escritura of ["a-suc", "v-suc", "pos-suc", "compra-suc", "c-sucursal"]) {
      expect(decl, `propaga a ${escritura}`).not.toContain(escritura);
    }
  });

  it("sigue sin hablar con Anthropic ni con el Agente comercial", () => {
    for (const prohibido of ["anthropic", "/conversations", "/messages", "generate-with-tools"]) {
      expect(HTML.toLowerCase(), `el Dashboard llama a ${prohibido}`).not.toContain(
        prohibido.toLowerCase(),
      );
    }
  });

  it("checkHealth sigue exigiendo éxito HTTP", () => {
    expect(declaracion("checkHealth")).toContain("if (!r.ok) throw");
    expect(textoDeSalud(true)).toBe("Conectado");
    expect(textoDeSalud(false)).toBe("Sin conexión");
  });
});
