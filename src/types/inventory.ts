/**
 * Contratos de datos de inventario resuelto.
 *
 * MotorReglas (Repo B) es la única fuente de verdad de las reglas: resuelve la
 * cascada local -> global -> fallback y decide el estado. Repo A solo consume y
 * presenta. Este módulo NO contiene lógica de negocio: ni calcula umbrales, ni
 * deriva estados, ni filtra colecciones.
 */

// ── Vocabularios ──────────────────────────────────────────────────────────────

/** Procedencia de la regla efectiva. v1 resuelve solo estos dos niveles. */
export type ReglaOrigen = "local" | "global";

/** Reservado para cuando MotorReglas exponga defaults por categoría. */
export type ReglaOrigenFuturo = ReglaOrigen | "categoria";

export type EstadoInventario = "normal" | "riesgo" | "bajo" | "agotado";

/** Razón que justifica `estado_inventario`. Cada código mapea a un estado. */
export type MotivoEstado =
  | "sin_alerta"
  | "days_of_cover_lt_window"
  | "stock_lte_reorder_point"
  | "stock_cero";

export type RiskReason = "days_of_cover_lt_window" | "stock_lte_reorder_point";

export type SourceOfTruth = "motorreglas";

// ── Bloques reutilizables ─────────────────────────────────────────────────────

/**
 * Regla efectiva ya resuelta por MotorReglas. Se comparte entre el estado por
 * SKU/sucursal y los candidatos a traslado, que aplican el mismo modelo.
 */
export interface EffectiveRule {
  reorder_point: number;
  safety_stock: number;
  lead_time_days: number | null;
  /** `false` cuando el valor proviene del default global, no de una regla propia. */
  regla_local: boolean;
  regla_origen: ReglaOrigen;
  /** Umbral que gobernó la decisión. Coincide con la regla efectiva aplicada. */
  umbral_aplicado: number;
}

/** Trazabilidad de la resolución. */
export interface Traceable {
  source_of_truth: SourceOfTruth;
  /** ISO-8601 datetime. Momento en que MotorReglas resolvió el dato. */
  as_of: string;
}

export interface ProductRef {
  sku: string;
  product_name: string;
  category_id: string | null;
  category_name: string | null;
}

export interface BranchRef {
  branch_id: string;
  branch_name: string;
}

// ── Contrato canónico ─────────────────────────────────────────────────────────

export interface InventoryResolvedItem
  extends ProductRef, BranchRef, EffectiveRule, Traceable {
  stock: number;
  /** `null` cuando no hay ventas en la ventana y la cobertura no es calculable. */
  days_of_cover: number | null;
  venta_promedio_diaria: number | null;
  bajo_reorder_point: boolean;
  agotado: boolean;
  estado_inventario: EstadoInventario;
  motivo_estado: MotivoEstado;
}

// ── Shapes derivados ──────────────────────────────────────────────────────────

/** Mismo shape que el canónico, con el estado acotado a los dos que aplican. */
export interface LowStockItem extends InventoryResolvedItem {
  estado_inventario: Extract<EstadoInventario, "bajo" | "agotado">;
}

export interface RiskItem extends InventoryResolvedItem {
  risk_reason: RiskReason;
  /** Ventana usada para la cobertura. `null` si el riesgo no vino por cobertura. */
  risk_window_days: number | null;
}

/**
 * Par destino/origen bajo el mismo umbral efectivo. No extiende
 * `InventoryResolvedItem`: no describe un SKU en una sucursal, sino la relación
 * entre dos. Comparte con él la regla efectiva y la trazabilidad.
 */
export interface TransferCandidateItem extends EffectiveRule, Traceable {
  sku: string;
  destino_branch_id: string;
  destino_branch_name: string;
  origen_branch_id: string;
  origen_branch_name: string;
  stock_destino: number;
  stock_origen: number;
  threshold_destino: number;
  threshold_origen: number;
  suggested_transfer_qty: number;
}

// ── Respuestas de API ─────────────────────────────────────────────────────────

export type FiltersApplied = Readonly<Record<string, unknown>>;

export interface Meta {
  page: number;
  page_size: number;
  total: number;
  /** ISO-8601 datetime en que se construyó la respuesta. */
  generated_at: string;
  source_of_truth: SourceOfTruth;
  /** Filtros que sí recortaron el conjunto. Nunca incluye los no soportados. */
  filters_applied: FiltersApplied;
  /**
   * Filtros que el controlador aceptó y validó pero que el origen NO aplicó:
   * `buildQuery` (inventory.datasource.ts) solo traduce un subconjunto a la API
   * de MotorReglas. Declararlos aquí, y no en `filters_applied`, evita que el
   * consumidor confíe en un recorte que nunca ocurrió.
   *
   * Opcional a propósito: la clave se omite cuando no hay nada que declarar, de
   * modo que las respuestas sin filtros ignorados conservan su forma actual.
   */
  filters_ignored?: FiltersApplied;
}

export interface Paginated<T> {
  data: T[];
  meta: Meta;
}

export type InventoryStatusResponse = Paginated<InventoryResolvedItem>;
export type LowStockResponse = Paginated<LowStockItem>;
export type RiskResponse = Paginated<RiskItem>;
export type TransfersResponse = Paginated<TransferCandidateItem>;

// ── Type guards ───────────────────────────────────────────────────────────────

const REGLA_ORIGEN: readonly ReglaOrigen[] = ["local", "global"];
const ESTADOS: readonly EstadoInventario[] = [
  "normal",
  "riesgo",
  "bajo",
  "agotado",
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

const isNullableNum = (v: unknown): v is number | null =>
  v === null || isNum(v);

const hasEffectiveRule = (v: Record<string, unknown>): boolean =>
  isNum(v.reorder_point) &&
  isNum(v.safety_stock) &&
  isNullableNum(v.lead_time_days) &&
  typeof v.regla_local === "boolean" &&
  REGLA_ORIGEN.includes(v.regla_origen as ReglaOrigen) &&
  isNum(v.umbral_aplicado);

const isTraceable = (v: Record<string, unknown>): boolean =>
  v.source_of_truth === "motorreglas" && typeof v.as_of === "string";

export const isInventoryResolvedItem = (
  value: unknown,
): value is InventoryResolvedItem =>
  isRecord(value) &&
  typeof value.sku === "string" &&
  typeof value.product_name === "string" &&
  typeof value.branch_id === "string" &&
  typeof value.branch_name === "string" &&
  isNum(value.stock) &&
  isNullableNum(value.days_of_cover) &&
  isNullableNum(value.venta_promedio_diaria) &&
  typeof value.bajo_reorder_point === "boolean" &&
  typeof value.agotado === "boolean" &&
  ESTADOS.includes(value.estado_inventario as EstadoInventario) &&
  hasEffectiveRule(value) &&
  isTraceable(value);

export const isLowStockItem = (value: unknown): value is LowStockItem =>
  isInventoryResolvedItem(value) &&
  (value.estado_inventario === "bajo" || value.estado_inventario === "agotado");

export const isRiskItem = (value: unknown): value is RiskItem =>
  isInventoryResolvedItem(value) &&
  typeof (value as RiskItem).risk_reason === "string" &&
  isNullableNum((value as RiskItem).risk_window_days);

export const isTransferCandidateItem = (
  value: unknown,
): value is TransferCandidateItem =>
  isRecord(value) &&
  typeof value.sku === "string" &&
  typeof value.destino_branch_id === "string" &&
  typeof value.destino_branch_name === "string" &&
  typeof value.origen_branch_id === "string" &&
  typeof value.origen_branch_name === "string" &&
  isNum(value.stock_destino) &&
  isNum(value.stock_origen) &&
  isNum(value.threshold_destino) &&
  isNum(value.threshold_origen) &&
  isNum(value.suggested_transfer_qty) &&
  hasEffectiveRule(value) &&
  isTraceable(value);
