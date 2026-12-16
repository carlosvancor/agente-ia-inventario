import { Router } from "express";
import {
  getProducts,
  getStock,
  getSucursales,
  getSucursalPorCodigo,
  venderProducto,
  ajustarStock,
  getVentas,
  getVentasPos,
} from "../controllers/inventory.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

// Enforcement global de las rutas de negocio de inventario/ventas.
router.use(requireAuth);

// ── Consultas ──────────────────────────────────────────────────────────────────
// GET /api/sucursales  → las 15 sedes reales, en orden estable por id.
// Es la única fuente válida de sucursales para cualquier interfaz: antes el
// dashboard las llevaba fijas y no coincidían con la base.
router.get("/sucursales", getSucursales);

// GET /api/sucursales/por-codigo?codigo=BOG-01 -> una sede, o found:false.
// No la ensombrece la de arriba: `router.get("/sucursales")` es coincidencia
// exacta de ruta, no de prefijo. Hereda el `requireAuth` global del router.
router.get("/sucursales/por-codigo", getSucursalPorCodigo);

// GET /api/buscar?buscar=aceite&sucursal=1&pagina=1&limite=5
router.get("/buscar", getProducts);

// GET /api/stock/:sku  → stock detallado por sucursal
router.get("/stock/:sku", getStock);

// ── Operaciones de inventario ──────────────────────────────────────────────────
// POST /api/vender     Body: { sku, cantidad, sucursalId?, clienteId?, origen? }
// requireAuth: público en el demo; exige sesión si AUTH_ENFORCED=true.
router.post("/vender", requireAuth, venderProducto);

// PATCH /api/stock/ajustar  Body: { sku, sucursalId, cantidad }
router.patch("/stock/ajustar", requireAuth, ajustarStock);

// ── Historial ──────────────────────────────────────────────────────────────────
// GET /api/ventas/pos?fecha=YYYY-MM-DD&sucursalId=...  → ventas POS del día
router.get("/ventas/pos", getVentasPos);

// GET /api/ventas?limit=20  → ventas recientes + resumen del día
router.get("/ventas", getVentas);

export default router;
