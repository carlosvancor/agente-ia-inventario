-- Auditoria de consultas de la API interna (FC-C2).
--
-- ============================================================================
-- POR QUE UNA TABLA NUEVA Y NO UNA COLUMNA MAS EN AuditoriaEjecucion
-- ============================================================================
--
-- Son cosas distintas. "AuditoriaEjecucion" describe una CORRIDA: lleva
-- traslados ejecutados, ordenes creadas y valor movido, su fila se abre antes
-- de empezar y se cierra al terminar. Una consulta no mueve nada y termina en
-- milisegundos. Meterla alli dejaria filas con diez columnas en cero y
-- convertiria el historico de corridas en algo que ya no se puede leer de un
-- vistazo.
--
-- ============================================================================
-- POR QUE correlationId ES OPCIONAL EN AuditoriaEjecucion
-- ============================================================================
--
-- Porque las corridas internas -las que lanza el propio Agente, sin peticion
-- externa detras- no tienen ninguno, y las filas anteriores a FC-C2 tampoco. Un
-- NOT NULL habria obligado a inventarle un valor a lo que ya existe, y un valor
-- inventado en una columna de trazabilidad es peor que una columna vacia.
--
-- ============================================================================
-- ADITIVA
-- ============================================================================
--
-- Una columna opcional y una tabla nueva. Ni un UPDATE, ni un backfill, ni un
-- ALTER que cambie el tipo de nada. Sobre una base con datos no toca ni una
-- fila existente.

-- AlterTable
ALTER TABLE "AuditoriaEjecucion" ADD COLUMN     "correlationId" TEXT;

-- CreateTable
CREATE TABLE "AuditoriaConsulta" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '',
    "actorExternoId" TEXT NOT NULL,
    "actorEmail" TEXT NOT NULL,
    "operacion" TEXT NOT NULL,
    "resultado" TEXT NOT NULL,
    "codigo" INTEGER NOT NULL,
    "duracionMs" INTEGER NOT NULL,
    "correlationId" TEXT NOT NULL,
    "creadaEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditoriaConsulta_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditoriaConsulta_correlationId_idx" ON "AuditoriaConsulta"("correlationId");

-- CreateIndex
CREATE INDEX "AuditoriaConsulta_organizationId_creadaEn_idx" ON "AuditoriaConsulta"("organizationId", "creadaEn");

-- CreateIndex
CREATE INDEX "AuditoriaConsulta_actorExternoId_idx" ON "AuditoriaConsulta"("actorExternoId");

-- AddForeignKey
ALTER TABLE "AuditoriaConsulta" ADD CONSTRAINT "AuditoriaConsulta_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

