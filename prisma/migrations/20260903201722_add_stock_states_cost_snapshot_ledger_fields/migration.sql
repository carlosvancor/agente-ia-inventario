-- Cimientos de datos para alertas, Balanceo, traslados y finanzas.
--
-- Todo es ADITIVO: columnas nuevas con valor por defecto o nulables, y valores
-- nuevos en un enum. Ninguna fila existente se reescribe.
--
-- Los invariantes de stock se declaran como CHECK, no solo como comprobaciones
-- de servicio: asi son imposibles de violar venga la escritura de donde venga,
-- incluido un seed o una consulta a mano.

-- ── 1. Tipos de movimiento ───────────────────────────────────────────────────
-- Se anaden por separado porque PostgreSQL no permite varios ADD VALUE en una
-- misma sentencia. Los tres existentes (AJUSTE, VENTA, COMPRA) no se tocan.
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'RESERVA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'LIBERACION_RESERVA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'TRASLADO_SALIDA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'TRASLADO_ENTRADA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'DEVOLUCION_CLIENTE';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'DEVOLUCION_PROVEEDOR';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'MERMA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'CUARENTENA';
ALTER TYPE "TipoMovimiento" ADD VALUE IF NOT EXISTS 'LIBERACION_CUARENTENA';

-- ── 2. Estados de stock ──────────────────────────────────────────────────────
ALTER TABLE "Inventario" ADD COLUMN     "reservada" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "enTransito" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "cuarentena" INTEGER NOT NULL DEFAULT 0;

-- ── 3. Snapshot del costo en la venta ────────────────────────────────────────
-- Nulable: las ventas anteriores no tienen de donde sacarlo.
ALTER TABLE "Venta" ADD COLUMN     "costoUnitario" DOUBLE PRECISION;

-- ── 4. Ledger: vinculo con el documento y campo afectado ─────────────────────
ALTER TABLE "MovimientoInventario" ADD COLUMN     "entidadTipo" TEXT,
ADD COLUMN     "entidadId" INTEGER,
ADD COLUMN     "campoAfectado" TEXT NOT NULL DEFAULT 'cantidad';

-- CreateIndex
CREATE INDEX "MovimientoInventario_entidadTipo_entidadId_idx"
  ON "MovimientoInventario"("entidadTipo", "entidadId");

-- ── 5. Invariantes, en la base ───────────────────────────────────────────────
--
-- `disponible = cantidad - reservada - cuarentena` no se almacena; que sea >= 0
-- se deriva de las dos ultimas restricciones y no necesita una propia.
ALTER TABLE "Inventario"
  ADD CONSTRAINT "Inventario_cantidad_no_negativa"   CHECK ("cantidad"   >= 0),
  ADD CONSTRAINT "Inventario_reservada_no_negativa"  CHECK ("reservada"  >= 0),
  ADD CONSTRAINT "Inventario_enTransito_no_negativa" CHECK ("enTransito" >= 0),
  ADD CONSTRAINT "Inventario_cuarentena_no_negativa" CHECK ("cuarentena" >= 0),
  ADD CONSTRAINT "Inventario_comprometido_cabe_en_cantidad"
    CHECK ("reservada" + "cuarentena" <= "cantidad");

-- Solo cuatro valores tienen sentido para campoAfectado. Un quinto valor
-- romperia la reconciliacion en silencio, asi que la base lo rechaza.
ALTER TABLE "MovimientoInventario"
  ADD CONSTRAINT "MovimientoInventario_campoAfectado_valido"
    CHECK ("campoAfectado" IN ('cantidad', 'reservada', 'enTransito', 'cuarentena'));
