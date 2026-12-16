/**
 * Controladores HTTP de inventario v1.
 *
 * Solo traducen HTTP <-> repositorio: leen query/params, construyen los
 * *QueryParams tipados, delegan en InventoryRepository y serializan el envelope
 * { data, meta }. NO recalculan reglas ni estados — vienen resueltos de
 * MotorReglas — y no conocen el InventoryDataSource.
 */

import type { NextFunction, Request, Response } from "express";
import {
  InventoryDataSourceError,
  InventoryShapeError,
  MAX_PAGE_SIZE,
  type InventoryRepository,
  type LowStockQueryParams,
  type RiskQueryParams,
  type SortOrder,
  type StatusQueryParams,
  type TransfersQueryParams,
} from "../data/inventory.repository";
import type {
  EstadoInventario,
  InventoryResolvedItem,
  Paginated,
  ReglaOrigen,
  RiskReason,
  SourceOfTruth,
} from "../types/inventory";

// ── Errores de validación de entrada ──────────────────────────────────────────

/**
 * Un parámetro llegó con un valor que el contrato no admite. Se responde 400 en
 * vez de ignorar el filtro: devolver resultados sin filtrar ante un `estado`
 * inválido induciría a error al cliente.
 */
class QueryValidationError extends Error {
  constructor(
    readonly parameter: string,
    readonly received: unknown,
    readonly expected: string,
  ) {
    super(`Parámetro "${parameter}" inválido. Se esperaba: ${expected}.`);
    this.name = "QueryValidationError";
  }
}

// ── Parsing de query params ───────────────────────────────────────────────────

const ESTADOS: readonly EstadoInventario[] = [
  "normal",
  "riesgo",
  "bajo",
  "agotado",
];
const ESTADOS_BAJO = ["bajo", "agotado"] as const;
const ORIGENES: readonly ReglaOrigen[] = ["local", "global"];
const RISK_REASONS: readonly RiskReason[] = [
  "days_of_cover_lt_window",
  "stock_lte_reorder_point",
];
const ORDENES: readonly SortOrder[] = ["asc", "desc"];

/** Express tipa query como string | string[] | ParsedQs; aquí solo escalares. */
const asString = (value: unknown, parameter: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new QueryValidationError(parameter, value, "un valor de texto único");
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const asPositiveInt = (
  value: unknown,
  parameter: string,
): number | undefined => {
  const raw = asString(value, parameter);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new QueryValidationError(parameter, value, "un entero mayor que 0");
  }
  return parsed;
};

const asEnum = <T extends string>(
  value: unknown,
  parameter: string,
  allowed: readonly T[],
): T | undefined => {
  const raw = asString(value, parameter);
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) {
    throw new QueryValidationError(parameter, value, allowed.join(" | "));
  }
  return raw as T;
};

/** Filtros y paginación comunes a status, low-stock y risk. */
const parseCommon = (query: Request["query"]) => ({
  branch_id: asString(query.branch_id, "branch_id"),
  sku: asString(query.sku, "sku"),
  category_id: asString(query.category_id, "category_id"),
  rule_origin: asEnum(query.rule_origin, "rule_origin", ORIGENES),
  page: asPositiveInt(query.page, "page"),
  page_size: asPositiveInt(query.page_size, "page_size"),
  sort: asString(query.sort, "sort") as StatusQueryParams["sort"],
  order: asEnum(query.order, "order", ORDENES),
});

// ── Summary ───────────────────────────────────────────────────────────────────

/**
 * Por qué un contador de /summary no es exacto. Se acumulan: la limitación de
 * página es condicional, las otras dos son estructurales mientras MotorReglas no
 * exponga más ramas que `bajo`.
 */
export type SummaryApproximation =
  | "total_skus_is_low_stock_branch"
  | "branches_from_low_stock_sample"
  | "page_limited_low_stock";

export interface InventorySummaryData {
  /**
   * ⚠️ No es el total del catálogo: hoy vale exactamente lo mismo que
   * `bajo_stock_count`. MotorReglas no expone una rama de catálogo completo. Se
   * conserva la clave para no romper a quien ya la lee; ver `composeSummary`.
   */
  total_skus: number;
  /** Cota INFERIOR: solo sucursales presentes en la rama `bajo`. */
  branches: number;
  bajo_stock_count: number;
  riesgo_count: number;
  /** Conteo de `estado_inventario === "agotado"` sobre la página traída. */
  agotado_count: number;
  transfer_candidates_count: number;
  /** `true` si algún contador de arriba es aproximado. */
  approximate: boolean;
  /** Vacío solo si `approximate` es `false`. */
  approximation_reason: SummaryApproximation[];
}

export interface InventorySummaryResponse {
  data: InventorySummaryData;
  meta: {
    generated_at: string;
    source_of_truth: SourceOfTruth;
  };
}

/**
 * Extensión opcional del repositorio. Si el origen puede agregar del lado de
 * MotorReglas, se delega; si no, el controlador compone el resumen a partir de los
 * `meta.total` de consultas filtradas.
 */
export interface InventorySummaryProvider {
  getSummary(): Promise<InventorySummaryData>;
}

const hasSummarySupport = (
  repository: InventoryRepository,
): repository is InventoryRepository & InventorySummaryProvider =>
  typeof (repository as Partial<InventorySummaryProvider>).getSummary ===
  "function";

const SOURCE_OF_TRUTH: SourceOfTruth = "motorreglas";

/** Página mínima: solo interesa `meta.total`, no las filas. */
const COUNT_ONLY = { page: 1, page_size: 1 } as const;

// ── Controlador ───────────────────────────────────────────────────────────────

export class InventoryController {
  constructor(private readonly repository: InventoryRepository) {}

  getStatus = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const params: StatusQueryParams = {
        ...parseCommon(req.query),
        estado: asEnum(req.query.estado, "estado", ESTADOS),
      };
      res.status(200).json(await this.repository.getStatus(params));
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  getLowStock = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const params: LowStockQueryParams = {
        ...parseCommon(req.query),
        estado: asEnum(req.query.estado, "estado", ESTADOS_BAJO),
      };
      res.status(200).json(await this.repository.getLowStock(params));
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  getRisk = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const params: RiskQueryParams = {
        ...parseCommon(req.query),
        risk_reason: asEnum(req.query.risk_reason, "risk_reason", RISK_REASONS),
        window_days: asPositiveInt(req.query.window_days, "window_days"),
      };
      res.status(200).json(await this.repository.getRisk(params));
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  getTransfers = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const params: TransfersQueryParams = {
        sku: asString(req.query.sku, "sku"),
        category_id: asString(req.query.category_id, "category_id"),
        destino_branch_id: asString(
          req.query.destino_branch_id,
          "destino_branch_id",
        ),
        origen_branch_id: asString(
          req.query.origen_branch_id,
          "origen_branch_id",
        ),
        rule_origin: asEnum(req.query.rule_origin, "rule_origin", ORIGENES),
        page: asPositiveInt(req.query.page, "page"),
        page_size: asPositiveInt(req.query.page_size, "page_size"),
        sort: asString(req.query.sort, "sort") as TransfersQueryParams["sort"],
        order: asEnum(req.query.order, "order", ORDENES),
      };
      res.status(200).json(await this.repository.getTransfers(params));
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  /** Estado del SKU en todas sus sucursales. */
  getSkuDetail = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const sku = asString(req.params.sku, "sku");
      if (sku === undefined) {
        throw new QueryValidationError(
          "sku",
          req.params.sku,
          "un SKU no vacío",
        );
      }
      const result: Paginated<InventoryResolvedItem> =
        await this.repository.getStatus({ sku, page: 1, page_size: 100 });
      res.status(200).json(result);
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  getSummary = async (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const data = hasSummarySupport(this.repository)
        ? await this.repository.getSummary()
        : await this.composeSummary();

      const body: InventorySummaryResponse = {
        data,
        meta: {
          generated_at: new Date().toISOString(),
          source_of_truth: SOURCE_OF_TRUTH,
        },
      };
      res.status(200).json(body);
    } catch (err) {
      this.handleError(err, res, next);
    }
  };

  /**
   * Un GET por rama, contra el endpoint que de verdad mide cada cosa.
   *
   * La versión anterior pedía cuatro veces `getStatus` variando `estado`. Ese
   * filtro NO viaja a MotorReglas —`buildQuery` solo traduce `branch_id`, `sku` y
   * `window_days`—, así que las cuatro consultas emitían el mismo
   * `GET /inventory/low`, los cuatro contadores salían idénticos entre sí y
   * `/risk` no se consultaba nunca. Ahora cada contador sale de su rama.
   *
   * Lo que sigue sin poder medirse desde Repo A, y por eso se declara aproximado:
   *
   * - `total_skus`: MotorReglas no expone una rama de catálogo completo; la única
   *   colección general es `bajo`. El valor es, literalmente, el mismo que
   *   `bajo_stock_count`. Se mantiene la clave por compatibilidad, pero medirlo
   *   de verdad exige un conteo nuevo en Repo B. No se inventa aquí.
   *
   * - `branches`: se deriva de las sucursales presentes en la rama `bajo`. Una
   *   sucursal sin bajo stock no aparece nunca, así que es una cota inferior.
   *
   * - `agotado_count`: se cuenta sobre `estado_inventario` tal como lo emitió
   *   MotorReglas. Es agregación, no recálculo: Repo A no decide qué es estar
   *   agotado, solo suma las filas que ya venían marcadas. Si el total de la
   *   rama supera la página pedida, el conteo es parcial y se declara.
   *
   * Implementar `InventorySummaryProvider` en el repositorio —o que Repo B
   * exponga los conteos— elimina las tres aproximaciones de golpe.
   */
  private async composeSummary(): Promise<InventorySummaryData> {
    const [low, riesgo, transfers] = await Promise.all([
      // Página amplia: de estas filas salen `agotado_count` y `branches`.
      this.repository.getLowStock({ page: 1, page_size: MAX_PAGE_SIZE }),
      this.repository.getRisk({ ...COUNT_ONLY }),
      this.repository.getTransfers({ ...COUNT_ONLY }),
    ]);

    const approximation_reason: SummaryApproximation[] = [
      "total_skus_is_low_stock_branch",
      "branches_from_low_stock_sample",
    ];
    if (low.meta.total > low.meta.page_size) {
      approximation_reason.push("page_limited_low_stock");
    }

    return {
      total_skus: low.meta.total,
      branches: new Set(low.data.map((item) => item.branch_id)).size,
      bajo_stock_count: low.meta.total,
      riesgo_count: riesgo.meta.total,
      agotado_count: low.data.filter(
        (item) => item.estado_inventario === "agotado",
      ).length,
      transfer_candidates_count: transfers.meta.total,
      approximate: approximation_reason.length > 0,
      approximation_reason,
    };
  }

  /**
   * 400 entrada inválida del cliente.
   * 502 fallo del origen: el defecto está aguas arriba, y reintentar puede servir.
   * 500 shape roto: MotorReglas respondió pero incumple el contrato; reintentar no ayuda.
   */
  private handleError(err: unknown, res: Response, next: NextFunction): void {
    if (err instanceof QueryValidationError) {
      res.status(400).json({
        error: "invalid_query_parameter",
        message: err.message,
        parameter: err.parameter,
        expected: err.expected,
      });
      return;
    }

    if (err instanceof InventoryDataSourceError) {
      res.status(502).json({
        error: "inventory_data_source_error",
        message: err.message,
        operation: err.operation,
        step: err.step,
        upstream_status: err.upstreamStatus,
      });
      return;
    }

    if (err instanceof InventoryShapeError) {
      res.status(500).json({
        error: "inventory_shape_error",
        message: err.message,
        expectedType: err.expectedType,
        index: err.index,
      });
      return;
    }

    next(err);
  }
}
