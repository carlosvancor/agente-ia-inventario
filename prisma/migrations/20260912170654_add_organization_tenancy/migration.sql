-- Tenancy por organizacion (FC-B).
--
-- ============================================================================
-- POR QUE ESTA MIGRACION TIENE TRES FASES Y NO UNA
-- ============================================================================
--
-- "organizationId" es NOT NULL y las tablas ya tienen datos. Anadir una columna
-- NOT NULL con clave foranea sobre una tabla poblada no se puede hacer de un
-- golpe: las filas existentes no tendrian valor, y el valor que se les diera
-- tendria que existir ya en "Organizacion".
--
-- El orden es obligatorio, no cosmetico:
--
--   FASE 1   crear "Organizacion" y la organizacion del piloto
--   FASE 2   anadir la columna con DEFAULT vacio y RELLENARLA
--   FASE 2b  cambiar los indices unicos globales por compuestos
--   FASE 3   solo entonces, las claves foraneas
--
-- Invertir 2 y 3 hace fallar la migracion con violacion de clave foranea, y
-- ademas a mitad: unas tablas migradas y otras no.
--
-- ============================================================================
-- QUE PASA CON LOS DATOS QUE YA HAY
-- ============================================================================
--
-- Todo lo existente queda asignado a 'org-piloto'. Es una decision de producto y
-- no un detalle tecnico: la base actual contiene los datos de UN cliente, asi
-- que darselos todos a una organizacion describe la realidad.
--
-- Si esa base contuviera datos de varios clientes mezclados, esta migracion NO
-- los separaria, y no existe forma automatica de hacerlo. Habria que separarlos
-- antes.
--
-- ============================================================================
-- LO QUE ESTA MIGRACION NO HACE
-- ============================================================================
--
-- No activa Row Level Security. El aislamiento es de aplicacion: lo imponen la
-- extension de Prisma (src/tenancy/prisma-tenant.ts) y los filtros escritos a
-- mano en las 13 consultas crudas. Un rol de PostgreSQL con acceso directo
-- sigue viendo todas las filas de todas las organizaciones. RLS es un bloque
-- futuro y esta declarado como tal en docs/FC-B-tenancy.md.
--
-- Tampoco toca "Usuario"."email", que sigue siendo unico global: una persona
-- pertenece a una sola organizacion.


-- ============================ FASE 1 ============================
-- La tabla de inquilinos y la organizacion duena de lo que ya existe.

CREATE TABLE "Organizacion" (
    "id" TEXT NOT NULL,
    "nombre" TEXT NOT NULL,
    "activa" BOOLEAN NOT NULL DEFAULT true,
    "creadaEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Organizacion_pkey" PRIMARY KEY ("id")
);

-- Idempotente: si ya existe, no se toca.
INSERT INTO "Organizacion" ("id", "nombre", "activa", "creadaEn")
VALUES ('org-piloto', 'Piloto Demo', true, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;


-- ============================ FASE 2 ============================
-- La columna nace con DEFAULT vacio para que las filas existentes la acepten, y
-- acto seguido se rellena.
--
-- El DEFAULT se conserva a proposito: hace que el campo sea opcional en los
-- tipos de Prisma -la extension lo fija siempre en ejecucion- mientras la clave
-- foranea de la FASE 3 impide que el valor vacio sobreviva a un INSERT.

ALTER TABLE "Usuario" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Sucursal" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Producto" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Inventario" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "MovimientoInventario" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Venta" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Cliente" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Proveedor" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "OrdenCompra" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "DetalleCompra" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "CIMetrics" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Alerta" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Recomendacion" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Traslado" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AuditoriaEjecucion" ADD COLUMN     "organizationId" TEXT NOT NULL DEFAULT '';

-- El relleno. Sin esto, las claves foraneas de la FASE 3 fallan.
UPDATE "Usuario" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Sucursal" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Producto" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Inventario" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "MovimientoInventario" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Venta" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Cliente" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Proveedor" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "OrdenCompra" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "DetalleCompra" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "CIMetrics" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Alerta" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Recomendacion" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "Traslado" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';
UPDATE "AuditoriaEjecucion" SET "organizationId" = 'org-piloto' WHERE "organizationId" = '';


-- ============================ FASE 2b ===========================
-- Unicidad POR ORGANIZACION. Sin esto, dos clientes no pueden tener el mismo
-- SKU ni el mismo codigo de sede, y sembrar la segunda organizacion falla al
-- insertar.
--
-- El orden importa: primero se retira el indice global, despues se crea el
-- compuesto. Al reves, el global rechazaria filas que el compuesto permite.

DROP INDEX "Sucursal_codigo_key";
DROP INDEX "Producto_sku_key";
DROP INDEX "Alerta_clave_key";
DROP INDEX "Recomendacion_clave_key";

CREATE UNIQUE INDEX "Sucursal_organizationId_codigo_key" ON "Sucursal"("organizationId", "codigo");
CREATE UNIQUE INDEX "Producto_organizationId_sku_key" ON "Producto"("organizationId", "sku");
CREATE UNIQUE INDEX "Alerta_organizationId_clave_key" ON "Alerta"("organizationId", "clave");
CREATE UNIQUE INDEX "Recomendacion_organizationId_clave_key" ON "Recomendacion"("organizationId", "clave");


-- ============================ FASE 3 ============================
-- Ahora que ninguna fila tiene el valor vacio, las claves foraneas entran.
--
-- Son ademas lo que hace seguro el DEFAULT de la FASE 2: una fila insertada sin
-- organizacion tomaria el valor vacio, que no existe en "Organizacion", asi que
-- PostgreSQL la rechaza. El descuido no produce una fila huerfana sino un error.

ALTER TABLE "Usuario" ADD CONSTRAINT "Usuario_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Sucursal" ADD CONSTRAINT "Sucursal_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Producto" ADD CONSTRAINT "Producto_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Inventario" ADD CONSTRAINT "Inventario_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MovimientoInventario" ADD CONSTRAINT "MovimientoInventario_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Venta" ADD CONSTRAINT "Venta_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Cliente" ADD CONSTRAINT "Cliente_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Proveedor" ADD CONSTRAINT "Proveedor_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "OrdenCompra" ADD CONSTRAINT "OrdenCompra_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DetalleCompra" ADD CONSTRAINT "DetalleCompra_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CIMetrics" ADD CONSTRAINT "CIMetrics_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Alerta" ADD CONSTRAINT "Alerta_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Traslado" ADD CONSTRAINT "Traslado_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AuditoriaEjecucion" ADD CONSTRAINT "AuditoriaEjecucion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
