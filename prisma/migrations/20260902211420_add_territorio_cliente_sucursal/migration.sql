-- Territorio del CRM.
--
-- Sucursal gana ciudad y departamento como columnas. Hasta ahora la geografia
-- se aplanaba en `ubicacion` ("Medellin, Antioquia"), y agrupar por
-- departamento obligaba a partir texto por la coma.
--
-- Cliente gana `sucursalPreferidaId`: su sede habitual, y el unico punto donde
-- el CRM guarda territorio. Ciudad y departamento del cliente se DERIVAN de la
-- sucursal, no se copian, para que no puedan contradecirse.
--
-- Todo es NULLABLE: las filas existentes siguen siendo validas sin reescribir
-- ni una. Esta migracion no toca datos; rellenarlos es trabajo del seed.

-- AlterTable
ALTER TABLE "Sucursal" ADD COLUMN     "ciudad" TEXT,
ADD COLUMN     "departamento" TEXT;

-- AlterTable
ALTER TABLE "Cliente" ADD COLUMN     "sucursalPreferidaId" INTEGER;

-- CreateIndex
CREATE INDEX "Cliente_sucursalPreferidaId_idx" ON "Cliente"("sucursalPreferidaId");

-- AddForeignKey
-- ON DELETE SET NULL: cerrar una sede deja clientes sin territorio, nunca los borra.
ALTER TABLE "Cliente" ADD CONSTRAINT "Cliente_sucursalPreferidaId_fkey" FOREIGN KEY ("sucursalPreferidaId") REFERENCES "Sucursal"("id") ON DELETE SET NULL ON UPDATE CASCADE;
