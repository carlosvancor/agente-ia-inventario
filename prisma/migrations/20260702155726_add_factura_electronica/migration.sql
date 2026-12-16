-- CreateEnum
CREATE TYPE "EstadoEnvio" AS ENUM ('PENDIENTE', 'ENVIADA', 'APROBADA', 'RECHAZADA');

-- CreateTable
CREATE TABLE "FacturaElectronica" (
    "id" SERIAL NOT NULL,
    "numero" TEXT NOT NULL,
    "serie" TEXT NOT NULL DEFAULT '000',
    "fechaEmision" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ventaId" INTEGER,
    "emisor" JSONB NOT NULL,
    "receptor" JSONB NOT NULL,
    "lineas" JSONB NOT NULL,
    "totales" JSONB NOT NULL,
    "formaPago" TEXT,
    "vuelto" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "cufe" TEXT NOT NULL,
    "qrData" TEXT NOT NULL,
    "estadoEnvio" "EstadoEnvio" NOT NULL DEFAULT 'PENDIENTE',
    "pacNombre" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FacturaElectronica_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FacturaElectronica_createdAt_idx" ON "FacturaElectronica"("createdAt");

-- AddForeignKey
ALTER TABLE "FacturaElectronica" ADD CONSTRAINT "FacturaElectronica_ventaId_fkey" FOREIGN KEY ("ventaId") REFERENCES "Venta"("id") ON DELETE SET NULL ON UPDATE CASCADE;
