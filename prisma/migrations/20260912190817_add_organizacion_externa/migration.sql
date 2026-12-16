-- Correspondencia de organizaciones externas (FC-C1).
--
-- ============================================================================
-- QUE ES Y POR QUE ES ADITIVA
-- ============================================================================
--
-- Una tabla nueva y nada mas: ni un ALTER sobre una tabla existente, ni un
-- UPDATE, ni un backfill. Aplicarla sobre una base con datos no los toca, y
-- retirarla es un DROP TABLE que no deja huerfanos -- la clave foranea va en
-- esta direccion, de OrganizacionExterna hacia Organizacion, no al reves.
--
-- ============================================================================
-- LAS DOS RESTRICCIONES, Y QUE IMPIDE CADA UNA
-- ============================================================================
--
-- PRIMARY KEY (proveedor, externalId)
--   Un mismo identificador externo no puede apuntar a dos organizaciones
--   internas. El proveedor forma parte de la identidad porque un uuid puede
--   significar cosas distintas en dos sistemas.
--
-- UNIQUE (organizationId)
--   Y al reves: una organizacion interna se corresponde con UNA externa como
--   maximo. Dos externas apuntando a la misma interna significaria que dos
--   inquilinos de Plataforma ven los mismos datos. Es una fuga entre clientes
--   creada por configuracion, y desde fuera es indistinguible de un error de
--   tecleo, asi que la impide la base en vez de una comprobacion que se puede
--   olvidar.
--
-- ON DELETE RESTRICT
--   Borrar una organizacion que todavia tiene correspondencia se rechaza. Lo
--   contrario -- borrarla en cascada -- dejaria a un sistema externo apuntando
--   a la nada y convertiria un borrado administrativo en una perdida de acceso
--   silenciosa.
--
-- ============================================================================
-- LO QUE ESTA MIGRACION NO HACE
-- ============================================================================
--
-- No crea ninguna correspondencia. La tabla nace vacia a proposito: vincular
-- una organizacion real es una decision administrativa que se toma con el CLI
-- `db:vincular-organizacion`, nunca por migracion y nunca por HTTP.

-- CreateTable
CREATE TABLE "OrganizacionExterna" (
    "proveedor" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "activa" BOOLEAN NOT NULL DEFAULT true,
    "creadaEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizacionExterna_pkey" PRIMARY KEY ("proveedor","externalId")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizacionExterna_organizationId_key" ON "OrganizacionExterna"("organizationId");

-- AddForeignKey
ALTER TABLE "OrganizacionExterna" ADD CONSTRAINT "OrganizacionExterna_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organizacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

