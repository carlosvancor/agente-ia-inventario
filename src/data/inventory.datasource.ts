/**
 * InventoryDataSource contra MotorReglas, vía HTTP.
 *
 * ── Con qué habla ────────────────────────────────────────────────────────────
 * Exclusivamente con la API SÍNCRONA de consulta de MotorReglas: `GET
 * /inventory/low`, `/inventory/risk`, `/inventory/transfers` e `/inventory/sku`.
 * Un GET por consulta, respuesta inmediata, sin encolar ni sondear nada.
 *
 * ── Por qué HTTP y no SQL ────────────────────────────────────────────────────
 * El Postgres de MotorReglas (`plataforma-postgres`) expone 5432/tcp SIN binding al
 * host, así que Repo A no puede consultarlo directamente. El único servicio
 * publicado es `reglas-api` en 127.0.0.1:3000.
 *
 * ── Configuración y transporte ───────────────────────────────────────────────
 * `loadMotorReglasConfig` lee MOTOR_REGLAS_BASE_URL, MOTOR_REGLAS_TOKEN y MOTOR_REGLAS_FLOW_ID
 * del entorno. Cada petición sale por `fetch` con un AbortController que la
 * corta a MOTOR_REGLAS_TIMEOUT_MS; el token viaja en `X-Reglas-Token` y nunca se
 * registra en logs.
 *
 * ── Frontera de responsabilidad ──────────────────────────────────────────────
 * MotorReglas es la única fuente de verdad de las reglas y los estados. Este
 * módulo no calcula ni deriva ninguno: si las filas no traen los campos que el
 * contrato exige, `assertContractCoverage` falla con un error explícito que
 * dice cuáles faltan. Añadirlos es trabajo de Repo B.
 */

import {
  InventoryDataSourceError,
  type InventoryDataSource,
  type LowStockQueryParams,
  type RawPage,
  type Resolved,
  type RiskQueryParams,
  type StatusQueryParams,
  type TransfersQueryParams,
} from "./inventory.repository";

// ── Configuración ─────────────────────────────────────────────────────────────

export interface MotorReglasDataSourceConfig {
  baseUrl: string;
  /** Token de RULES_EDIT_TOKEN / RULES_READ_TOKEN. Nunca se registra en logs. */
  token: string;
  flowId: string;
  /** Corte del AbortController en cada GET a /inventory/*. */
  requestTimeoutMs: number;
}

export const loadMotorReglasConfig = (
  env: NodeJS.ProcessEnv = process.env,
): MotorReglasDataSourceConfig => ({
  baseUrl: env.MOTOR_REGLAS_BASE_URL ?? "http://127.0.0.1:3000",
  token: env.MOTOR_REGLAS_TOKEN ?? "",
  flowId: env.MOTOR_REGLAS_FLOW_ID ?? "",
  requestTimeoutMs: Number(env.MOTOR_REGLAS_TIMEOUT_MS ?? 10_000),
});

// ── Contrato de la respuesta de MotorReglas ──────────────────────────────────────

/** Rama de inventario que expone la API síncrona de MotorReglas. */
type Intent = "bajo" | "riesgo" | "transferencia" | "detalle";

/** Segmento de `GET /inventory/:rama` para cada intención. */
const PATH_BY_INTENT: Record<Intent, string> = {
  bajo: "low",
  riesgo: "risk",
  transferencia: "transfers",
  // Recurso singular: el SKU en TODAS sus sucursales, sin filtro de stock bajo.
  detalle: "sku",
};

/** Envelope de `GET /inventory/*` en MotorReglas. */
interface SyncQueryResponse {
  rows?: unknown[];
  total?: number;
  query?: string;
}

/** Paso del pipeline donde ocurrió el fallo. */
type Step = "config" | "query" | "extract" | "coverage";

/** Error con el paso adjunto, para que el 502 diga dónde se rompió. */
class MotorReglasStepError extends Error {
  constructor(
    readonly step: Step,
    message: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "MotorReglasStepError";
  }
}

/**
 * Aplana la cadena de causas. `fetch` de undici siempre lanza "fetch failed"
 * y esconde el motivo real (ECONNREFUSED, ENOTFOUND, timeout…) en `cause`.
 */
const describe = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // `cause` es ES2022 y el lib del proyecto es anterior; se lee vía cast.
  const causeOf = (e: Error): unknown =>
    (e as Error & { cause?: unknown }).cause;

  const partes = [err.message];
  let causa: unknown = causeOf(err);
  let guard = 0;
  while (causa instanceof Error && guard++ < 4) {
    const code = (causa as NodeJS.ErrnoException).code;
    partes.push(`${causa.message}${code ? ` [${code}]` : ""}`);
    causa = causeOf(causa);
  }
  return partes.join(" ← ");
};

/** Traza la presencia de la config sin revelar el token. */
const logConfig = (c: MotorReglasDataSourceConfig): void => {
  const token = c.token
    ? `${c.token.slice(0, 5)}…(${c.token.length})`
    : "(ausente)";
  console.info(
    `[motorreglas] base=${c.baseUrl} flow=${c.flowId || "(ausente)"} token=${token}`,
  );
};

// ── Mapeo al contrato ─────────────────────────────────────────────────────────

/**
 * Campos que el contrato exige y MotorReglas NO emite hoy.
 *
 * Tres de ellos (`estado_inventario`, `motivo_estado` y el booleano `agotado`)
 * son decisiones de regla: derivarlos aquí violaría la premisa de que MotorReglas
 * es la única fuente de verdad. Los otros son datos que sus queries no
 * seleccionan — `branch_id` en particular, porque las filas traen `branch_code`
 * y resolverlo exigiría un lookup contra `core.branches`, inalcanzable desde
 * Repo A.
 */
const CAMPOS_COMUNES = [
  "category_id",
  "category_name",
  "estado_inventario",
  "motivo_estado",
] as const;

/**
 * La rama de traslados describe una relación entre dos sucursales, no un SKU en
 * una: no tiene `branch_id` sino el par destino/origen. Exigir el campo común a
 * todas las ramas rechazaba filas perfectamente válidas.
 */
const CAMPOS_POR_RAMA: Record<Intent, readonly string[]> = {
  bajo: [...CAMPOS_COMUNES, "branch_id"],
  riesgo: [...CAMPOS_COMUNES, "branch_id"],
  transferencia: [...CAMPOS_COMUNES, "destino_branch_id", "origen_branch_id"],
  // El detalle describe un SKU en una sucursal concreta por fila, igual que las
  // ramas operativas.
  detalle: [...CAMPOS_COMUNES, "branch_id"],
};

/* ─────────────────────────────────────────────────────────────────────────────
 * B3-A · Checklist del Paso 0 — verificación de cobertura del contrato
 *
 * PENDIENTE DE EJECUTAR. Requiere MotorReglas arriba (contenedor
 * `plataforma-reglas-api`, http://localhost:3000) y Repo A en el 3002. En la
 * última revisión el contenedor estaba en estado `created`, sin puertos y sin
 * logs, así que ningún endpoint v1 pudo probarse. Nada de lo que sigue está
 * confirmado contra la API real.
 *
 * Endpoints a probar, en este orden:
 *
 *   1. GET /api/v1/inventory/low-stock?branch_id=BOD-A   → rama `bajo`
 *   2. GET /api/v1/inventory/risk?window_days=14         → rama `riesgo`
 *   3. GET /api/v1/inventory/transfers                   → rama `transferencia`
 *   4. GET /api/v1/inventory/skus/:sku                   → rama `detalle`
 *
 * Qué mirar en cada respuesta. Los tres fallos posibles se distinguen por el
 * código y por el cuerpo; no hay que inferirlos:
 *
 *   a) 502 con `step: "coverage"` — FALTA UNA CLAVE.
 *      Lo lanza `assertContractCoverage` (abajo). Solo inspecciona `rows[0]` y
 *      solo estas claves, con `in`: un valor `null` PASA, la clave ausente NO.
 *        · bajo | riesgo | detalle : category_id, category_name,
 *          estado_inventario, motivo_estado, branch_id
 *        · transferencia           : category_id, category_name,
 *          estado_inventario, motivo_estado, destino_branch_id, origen_branch_id
 *      El mensaje ya enumera los que faltan. Sospecha principal: MotorReglas emite
 *      `branch_code`, no `branch_id` (ver CAMPOS_POR_RAMA). Arreglo en Repo B.
 *
 *   b) 500 `inventory_shape_error` — TIPO INCORRECTO.
 *      La clave existe, pero el valor no cumple el type guard
 *      (src/types/inventory.ts). `assertContractCoverage` NO valida tipos, así
 *      que esto aparece más tarde, en el repositorio. Candidatos: `stock`,
 *      `reorder_point`, `safety_stock`, `umbral_aplicado` como texto en vez de
 *      número; `regla_origen` fuera de {local, global}; `regla_local`,
 *      `bajo_reorder_point` o `agotado` no booleanos; `days_of_cover`,
 *      `venta_promedio_diaria` o `lead_time_days` con algo que no sea número o
 *      null. El cuerpo trae `index` y `expectedType`. Arreglo en Repo B.
 *
 *   c) 502 con `step: "config" | "query" | "extract"` — TRANSPORTE O ENVELOPE.
 *      config  → faltan MOTOR_REGLAS_TOKEN / MOTOR_REGLAS_FLOW_ID en el entorno de Repo A.
 *      query   → MotorReglas respondió no-2xx; `upstream_status` lleva el código.
 *      extract → respondió 2xx pero sin `rows`; el mensaje lista las claves que
 *                sí vinieron.
 *      Solo `config` se arregla en Repo A.
 *
 * Resultado esperado del bloque: una tabla endpoint × (código, step, campos
 * faltantes) en docs/AGENTE_INVENTARIO.md §6.2, que sustituya la hipótesis
 * actual por hechos. Mientras esa tabla no exista, los skills v1 del agente
 * (inventario_bajo, inventario_riesgo, transferencias, detalle_sku) siguen sin
 * base verificada.
 *
 * Nota: 200 con `rows: []` NO valida nada. `assertContractCoverage` retorna
 * temprano con cero filas, así que un conjunto vacío pasa todos los chequeos sin
 * ejercitarlos. Hay que probar con datos: `branch_id` y `sku` que existan.
 * ────────────────────────────────────────────────────────────────────────── */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Renombra lo que sí llega y añade metadatos que NO son reglas
 * (`source_of_truth` es un hecho; `as_of` es el instante de la resolución).
 * Todo lo demás se propaga tal cual: aquí no se calcula nada.
 */
const mapRow = (row: unknown, asOf: string): Record<string, unknown> => {
  if (!isRecord(row)) return {};
  const { name, ...rest } = row;
  return {
    ...rest,
    ...(typeof name === "string" ? { product_name: name } : {}),
    source_of_truth: "motorreglas",
    as_of: asOf,
  };
};

/**
 * Falla en cuanto detecta que las filas no pueden cumplir el contrato, en vez
 * de dejar que el repositorio lance un InventoryShapeError genérico. El mensaje
 * dice exactamente qué debe añadir MotorReglas.
 */
const assertContractCoverage = (
  rows: Record<string, unknown>[],
  intent: Intent,
): void => {
  if (rows.length === 0) return;
  const faltantes = CAMPOS_POR_RAMA[intent].filter(
    (campo) => !(campo in rows[0]),
  );
  if (faltantes.length > 0) {
    throw new MotorReglasStepError(
      "coverage",
      `MotorReglas no emite los campos requeridos por el contrato: ` +
        `${faltantes.join(", ")}. Repo A no puede derivarlos sin recalcular ` +
        `reglas. Deben añadirse a las saved queries de skills.js (Repo B).`,
    );
  }
};

// ── Implementación ────────────────────────────────────────────────────────────

export class MotorReglasHttpDataSource implements InventoryDataSource {
  constructor(private readonly config: MotorReglasDataSourceConfig) {}

  async queryStatus(params: Resolved<StatusQueryParams>): Promise<RawPage> {
    // Con `sku` la intención es detalle del recurso, no la vista operativa:
    // /inventory/sku devuelve el SKU en TODAS sus sucursales, incluidas las que
    // tienen stock normal. Reutilizar la rama `bajo` daba una visión parcial.
    if (typeof params.sku === "string" && params.sku) {
      return this.runIntent("detalle", params);
    }
    // Sin `sku` no hay rama "estado general" en MotorReglas; la aproximación más
    // cercana sigue siendo `bajo`, que cubre el caso de uso del dashboard.
    return this.runIntent("bajo", params);
  }

  async queryLowStock(params: Resolved<LowStockQueryParams>): Promise<RawPage> {
    return this.runIntent("bajo", params);
  }

  async queryRisk(params: Resolved<RiskQueryParams>): Promise<RawPage> {
    return this.runIntent("riesgo", params);
  }

  async queryTransfers(
    params: Resolved<TransfersQueryParams>,
  ): Promise<RawPage> {
    return this.runIntent("transferencia", params);
  }

  /**
   * Consulta la rama en un solo GET y devuelve la página ya recortada.
   *
   * Sustituye al ciclo run + poll: el motor de flows solo publica las hojas
   * activas del grafo (engine.js:276), así que los nodos intermedios
   * low/risk/transfer ejecutaban pero no eran observables.
   */
  private async runIntent(
    intent: Intent,
    params: { page: number; page_size: number } & Record<string, unknown>,
  ): Promise<RawPage> {
    this.assertConfigured();
    logConfig(this.config);

    const path = `/inventory/${PATH_BY_INTENT[intent]}${this.buildQuery(params)}`;
    const res = await this.fetchJson<SyncQueryResponse>(path);

    if (!Array.isArray(res.rows)) {
      throw new MotorReglasStepError(
        "extract",
        `MotorReglas no devolvió "rows" en ${path}. ` +
          `Claves recibidas: ${Object.keys(res).join(", ") || "(ninguna)"}.`,
      );
    }

    const asOf = new Date().toISOString();
    const rows = res.rows.map((r: unknown) => mapRow(r, asOf));
    console.info(
      `[motorreglas] ${path} query=${res.query ?? "?"} filas=${rows.length}`,
    );
    assertContractCoverage(rows, intent);

    // MotorReglas devuelve el conjunto completo (LIMIT 100 en sus queries); la
    // paginación se aplica aquí porque su API no la soporta.
    const start = (params.page - 1) * params.page_size;
    return {
      rows: rows.slice(start, start + params.page_size),
      total: rows.length,
    };
  }

  /** Traduce los filtros de Repo A a la query string de MotorReglas. */
  private buildQuery(params: Record<string, unknown>): string {
    const qs = new URLSearchParams();
    // MotorReglas filtra por código de sucursal, no por id.
    if (typeof params.branch_id === "string" && params.branch_id) {
      qs.set("branch_code", params.branch_id);
    }
    if (typeof params.window_days === "number") {
      qs.set("window_days", String(params.window_days));
    }
    // Sin esto el filtro por SKU se perdía en silencio y la vista de detalle
    // devolvía la colección entera.
    if (typeof params.sku === "string" && params.sku) {
      qs.set("sku", params.sku);
    }
    const s = qs.toString();
    return s ? `?${s}` : "";
  }

  private assertConfigured(): void {
    if (!this.config.token || !this.config.flowId) {
      throw new MotorReglasStepError(
        "config",
        "Falta configuración de MotorReglas: define MOTOR_REGLAS_TOKEN y MOTOR_REGLAS_FLOW_ID.",
      );
    }
  }

  private async fetchJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.config.requestTimeoutMs,
    );

    try {
      const res = await fetch(`${this.config.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Reglas-Token": this.config.token,
          ...init.headers,
        },
      });

      if (!res.ok) {
        // No se incluye el cuerpo: podría arrastrar cabeceras o token.
        throw new MotorReglasStepError(
          "query",
          `MotorReglas respondió ${res.status} en ${path}.`,
          res.status,
        );
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Envuelve cualquier fallo del transporte en InventoryDataSourceError, que es
 * lo que el controlador sabe traducir a 502.
 */
export const createMotorReglasDataSource = (
  config: MotorReglasDataSourceConfig = loadMotorReglasConfig(),
): InventoryDataSource => {
  const source = new MotorReglasHttpDataSource(config);

  const wrap =
    <P>(operation: string, fn: (p: P) => Promise<RawPage>) =>
    async (params: P): Promise<RawPage> => {
      try {
        return await fn(params);
      } catch (err) {
        const step = err instanceof MotorReglasStepError ? err.step : undefined;
        const upstream =
          err instanceof MotorReglasStepError ? err.upstreamStatus : undefined;
        console.error(
          `[motorreglas] ✖ ${operation} falló en paso=${step ?? "desconocido"}` +
            `${upstream ? ` upstream=${upstream}` : ""}: ${describe(err)}`,
        );
        throw new InventoryDataSourceError(
          operation,
          new Error(describe(err)),
          step,
          upstream,
        );
      }
    };

  return {
    queryStatus: wrap("queryStatus", (p: Resolved<StatusQueryParams>) =>
      source.queryStatus(p),
    ),
    queryLowStock: wrap("queryLowStock", (p: Resolved<LowStockQueryParams>) =>
      source.queryLowStock(p),
    ),
    queryRisk: wrap("queryRisk", (p: Resolved<RiskQueryParams>) =>
      source.queryRisk(p),
    ),
    queryTransfers: wrap(
      "queryTransfers",
      (p: Resolved<TransfersQueryParams>) => source.queryTransfers(p),
    ),
  };
};
