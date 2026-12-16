/**
 * Capa de acceso a datos de inventario resuelto.
 *
 * Única puerta de entrada de Repo A a los datos que MotorReglas ya resolvió. NO
 * recalcula reglas ni estados: `reorder_point`, `safety_stock`, `regla_origen`,
 * `estado_inventario` y demás llegan decididos y se propagan tal cual.
 *
 * Tampoco sabe de HTTP: no importa Express, no construye respuestas y no
 * traduce a códigos de estado. Lanza errores tipados para que la capa superior
 * decida el mapeo.
 */

import type {
  EstadoInventario,
  FiltersApplied,
  InventoryResolvedItem,
  LowStockItem,
  Meta,
  Paginated,
  ReglaOrigen,
  RiskItem,
  RiskReason,
  SourceOfTruth,
  TransferCandidateItem,
} from "../types/inventory";
import {
  isInventoryResolvedItem,
  isLowStockItem,
  isRiskItem,
  isTransferCandidateItem,
} from "../types/inventory";

// ── Errores ───────────────────────────────────────────────────────────────────

/** Fallo al hablar con MotorReglas o con la base de datos. */
export class InventoryDataSourceError extends Error {
  constructor(
    readonly operation: string,
    readonly cause?: unknown,
    /** Fase del origen donde falló: config | run | poll | extract | coverage. */
    readonly step?: string,
    /** Código HTTP devuelto por el upstream, si el fallo fue una respuesta. */
    readonly upstreamStatus?: number,
  ) {
    // El mensaje arrastra el contexto para que un 502 sea diagnosticable sin
    // tener que leer los logs del servidor.
    const ctx = [
      step ? `paso=${step}` : undefined,
      upstreamStatus ? `upstream=${upstreamStatus}` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    const detalle = cause instanceof Error ? `: ${cause.message}` : "";
    super(
      `Fallo al consultar el origen de datos de inventario (${operation})` +
        `${ctx ? ` — ${ctx}` : ""}${detalle}`,
    );
    this.name = "InventoryDataSourceError";
  }
}

/**
 * Una fila no cumple el contrato de tipos. Protege a Repo A de cambios
 * inesperados en MotorReglas: es preferible fallar aquí que propagar datos rotos.
 */
export class InventoryShapeError extends Error {
  constructor(
    readonly expectedType: string,
    readonly index: number,
    readonly received: unknown,
  ) {
    super(
      `La fila ${index} no cumple el contrato ${expectedType}. ` +
        `El origen de datos devolvió una forma inesperada.`,
    );
    this.name = "InventoryShapeError";
  }
}

// ── Parámetros de consulta ────────────────────────────────────────────────────

export type SortOrder = "asc" | "desc";

export interface PaginationParams {
  /** Base 1. Default: 1. */
  page?: number;
  /** Default: 50. Se acota a MAX_PAGE_SIZE. */
  page_size?: number;
}

/**
 * El campo de orden se deriva del propio contrato, así que no puede
 * desincronizarse de los tipos.
 */
export interface SortParams<TField extends string> {
  sort?: TField;
  order?: SortOrder;
}

export type StatusSortField = keyof InventoryResolvedItem & string;
export type TransferSortField = keyof TransferCandidateItem & string;

export interface StatusQueryParams
  extends PaginationParams, SortParams<StatusSortField> {
  branch_id?: string;
  sku?: string;
  category_id?: string;
  estado?: EstadoInventario;
  rule_origin?: ReglaOrigen;
}

export interface LowStockQueryParams extends Omit<StatusQueryParams, "estado"> {
  /** Acotado: fuera de estos dos valores no es "bajo stock". */
  estado?: Extract<EstadoInventario, "bajo" | "agotado">;
}

export interface RiskQueryParams extends Omit<StatusQueryParams, "estado"> {
  risk_reason?: RiskReason;
  /** Ventana de cobertura a evaluar. La resuelve MotorReglas; aquí solo se pasa. */
  window_days?: number;
}

export interface TransfersQueryParams
  extends PaginationParams, SortParams<TransferSortField> {
  sku?: string;
  category_id?: string;
  destino_branch_id?: string;
  origen_branch_id?: string;
  rule_origin?: ReglaOrigen;
}

/** Params con la paginación ya normalizada, tal como los recibe el data source. */
export type Resolved<T extends PaginationParams> = Omit<
  T,
  "page" | "page_size"
> & {
  page: number;
  page_size: number;
};

// ── Origen de datos ───────────────────────────────────────────────────────────

/** Página cruda sin validar. `total` es el conteo sin paginar. */
export interface RawPage {
  rows: unknown[];
  total: number;
}

/**
 * Contrato del origen de datos. Lo implementa quien hable con MotorReglas: cliente
 * HTTP, SQL directo contra `core.*` o un ORM. Cambiar de implementación no
 * afecta al repositorio ni a sus consumidores.
 */
export interface InventoryDataSource {
  queryStatus(params: Resolved<StatusQueryParams>): Promise<RawPage>;
  queryLowStock(params: Resolved<LowStockQueryParams>): Promise<RawPage>;
  queryRisk(params: Resolved<RiskQueryParams>): Promise<RawPage>;
  queryTransfers(params: Resolved<TransfersQueryParams>): Promise<RawPage>;
}

// ── Repositorio ───────────────────────────────────────────────────────────────

export interface InventoryRepository {
  getStatus(
    params: StatusQueryParams,
  ): Promise<Paginated<InventoryResolvedItem>>;
  getLowStock(params: LowStockQueryParams): Promise<Paginated<LowStockItem>>;
  getRisk(params: RiskQueryParams): Promise<Paginated<RiskItem>>;
  getTransfers(
    params: TransfersQueryParams,
  ): Promise<Paginated<TransferCandidateItem>>;
}

// ── Helpers internos ──────────────────────────────────────────────────────────

export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

const SOURCE_OF_TRUTH: SourceOfTruth = "motorreglas";

const toPositiveInt = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return n > 0 ? n : fallback;
};

export const normalizePagination = (
  params: PaginationParams,
): { page: number; page_size: number } => ({
  page: toPositiveInt(params.page, DEFAULT_PAGE),
  page_size: Math.min(
    toPositiveInt(params.page_size, DEFAULT_PAGE_SIZE),
    MAX_PAGE_SIZE,
  ),
});

/**
 * Filtros que el origen aplica de verdad hoy: los tres que `buildQuery`
 * (inventory.datasource.ts) traduce a la query string de MotorReglas.
 *
 * Es la única lista que gobierna `meta.filters_applied`. El controlador acepta
 * bastantes más —`estado`, `category_id`, `rule_origin`, `risk_reason`,
 * `destino_branch_id`, `origen_branch_id`, `sort`, `order`—, los valida y los
 * pasa hasta aquí, pero no llegan al origen: anunciarlos como aplicados
 * describía mal la respuesta y hacía confiar en un recorte inexistente.
 *
 * MANTENER SINCRONIZADA CON `buildQuery`: cuando MotorReglas acepte un filtro
 * nuevo y `buildQuery` lo envíe, hay que añadirlo aquí en el mismo cambio.
 */
const FILTROS_EFECTIVOS: readonly string[] = ["branch_id", "sku", "window_days"];

/**
 * No son filtros del origen: la paginación la recorta Repo A sobre el conjunto
 * completo que devuelve MotorReglas. Ni se aplican allá ni se ignoran acá.
 */
const NO_SON_FILTROS: readonly string[] = ["page", "page_size"];

/** Reparto de los params entre lo que recortó el conjunto y lo que no. */
interface FilterSplit {
  applied: FiltersApplied;
  ignored: FiltersApplied;
}

const collectFilters = (params: object): FilterSplit => {
  const applied: Record<string, unknown> = {};
  const ignored: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || NO_SON_FILTROS.includes(key)) continue;
    if (FILTROS_EFECTIVOS.includes(key)) applied[key] = value;
    else ignored[key] = value;
  }

  return { applied: Object.freeze(applied), ignored: Object.freeze(ignored) };
};

/**
 * Avisa una vez por consulta. Es una limitación de la integración con MotorReglas,
 * no un error de quien llamó: el parámetro era válido y por eso no se responde
 * 400. El log existe para que la brecha sea visible en operación en vez de
 * quedar solo en el `meta` de la respuesta.
 */
const warnIgnoredFilters = (
  operation: string,
  ignored: FiltersApplied,
): void => {
  const nombres = Object.keys(ignored);
  if (nombres.length === 0) return;
  console.warn(
    `[inventory] ${operation}: filtros aceptados pero NO enviados a MotorReglas: ` +
      `${nombres.join(", ")}. El conjunto devuelto NO está recortado por ellos. ` +
      `Limitación de la integración (buildQuery solo traduce ` +
      `${FILTROS_EFECTIVOS.join(", ")}), no un fallo de la petición.`,
  );
};

export const buildMeta = (
  page: number,
  pageSize: number,
  total: number,
  filters: FiltersApplied,
  /** Se omite del payload si viene vacío: así no cambia la forma actual. */
  ignored?: FiltersApplied,
): Meta => ({
  page,
  page_size: pageSize,
  total,
  generated_at: new Date().toISOString(),
  source_of_truth: SOURCE_OF_TRUTH,
  filters_applied: filters,
  ...(ignored && Object.keys(ignored).length > 0
    ? { filters_ignored: ignored }
    : {}),
});

/**
 * Valida cada fila contra su type guard. Un fallo detiene la operación entera:
 * devolver una colección parcialmente válida sería peor que fallar.
 */
const mapRows = <T>(
  rows: unknown[],
  guard: (value: unknown) => value is T,
  expectedType: string,
): T[] =>
  rows.map((row, index) => {
    if (!guard(row)) throw new InventoryShapeError(expectedType, index, row);
    return row;
  });

export const mapToInventoryResolvedItems = (
  rawRows: unknown[],
): InventoryResolvedItem[] =>
  mapRows(rawRows, isInventoryResolvedItem, "InventoryResolvedItem");

export const mapToLowStockItems = (rawRows: unknown[]): LowStockItem[] =>
  mapRows(rawRows, isLowStockItem, "LowStockItem");

export const mapToRiskItems = (rawRows: unknown[]): RiskItem[] =>
  mapRows(rawRows, isRiskItem, "RiskItem");

export const mapToTransferCandidateItems = (
  rawRows: unknown[],
): TransferCandidateItem[] =>
  mapRows(rawRows, isTransferCandidateItem, "TransferCandidateItem");

// ── Implementación ────────────────────────────────────────────────────────────

export class InventoryRepositoryImpl implements InventoryRepository {
  constructor(private readonly dataSource: InventoryDataSource) {}

  async getStatus(
    params: StatusQueryParams,
  ): Promise<Paginated<InventoryResolvedItem>> {
    return this.fetchPage(
      params,
      "getStatus",
      (resolved) => this.dataSource.queryStatus(resolved),
      mapToInventoryResolvedItems,
    );
  }

  async getLowStock(
    params: LowStockQueryParams,
  ): Promise<Paginated<LowStockItem>> {
    return this.fetchPage(
      params,
      "getLowStock",
      (resolved) => this.dataSource.queryLowStock(resolved),
      mapToLowStockItems,
    );
  }

  async getRisk(params: RiskQueryParams): Promise<Paginated<RiskItem>> {
    return this.fetchPage(
      params,
      "getRisk",
      (resolved) => this.dataSource.queryRisk(resolved),
      mapToRiskItems,
    );
  }

  async getTransfers(
    params: TransfersQueryParams,
  ): Promise<Paginated<TransferCandidateItem>> {
    return this.fetchPage(
      params,
      "getTransfers",
      (resolved) => this.dataSource.queryTransfers(resolved),
      mapToTransferCandidateItems,
    );
  }

  /**
   * Normaliza -> consulta -> valida -> arma Meta. Los cuatro métodos comparten
   * esta secuencia; solo cambian el query y el mapeador.
   */
  private async fetchPage<TParams extends PaginationParams, TItem>(
    params: TParams,
    operation: string,
    query: (resolved: Resolved<TParams>) => Promise<RawPage>,
    map: (rawRows: unknown[]) => TItem[],
  ): Promise<Paginated<TItem>> {
    const { page, page_size } = normalizePagination(params);
    const resolved = { ...params, page, page_size } as Resolved<TParams>;

    let raw: RawPage;
    try {
      raw = await query(resolved);
    } catch (err) {
      // Si el origen ya clasificó el fallo, se propaga tal cual: re-envolverlo
      // perdería `step` y `upstreamStatus`, que es justo lo que hace
      // diagnosticable el 502.
      if (err instanceof InventoryDataSourceError) throw err;
      throw new InventoryDataSourceError(operation, err);
    }

    // El mapeo va fuera del try: un InventoryShapeError debe salir tal cual,
    // no disfrazado de fallo de conexión.
    const data = map(raw.rows);

    const { applied, ignored } = collectFilters(params);
    warnIgnoredFilters(operation, ignored);

    return {
      data,
      meta: buildMeta(page, page_size, raw.total, applied, ignored),
    };
  }
}
