-- Bloque 1D — cuánto dinero mueve una recomendación.
--
-- Escrita a mano. No se usa `prisma migrate diff`.
--
-- ── Por qué no basta con `impactoEstimado` ───────────────────────────────────
--
-- Son dos cifras distintas y confundirlas llevaría a aprobar lo que no toca.
--
--   `impactoEstimado` es lo que se GANA o se deja de perder al actuar: el margen
--   que se recupera, el capital que se desinmoviliza. Es el criterio para
--   ordenar el tablero.
--
--   `valorEstimado` es lo que se MUEVE: cantidad × costo de la mercancía. Es el
--   criterio para decidir si hace falta que alguien lo autorice.
--
-- Un traslado puede recuperar poco margen y aun así mover una fortuna en
-- mercancía —producto caro, margen estrecho—, y ese es precisamente el que no
-- debe ejecutarse solo. Con una sola columna, ese caso pasaría desapercibido.
--
-- ── Por qué se guarda en la recomendación y no solo en el traslado ───────────
--
-- Porque el límite se comprueba ANTES de ejecutar, cuando el traslado todavía
-- no existe. Sin esta columna habría que releer el catálogo de cada producto en
-- mitad de la corrida para saber si cabe en el tope, que es el patrón de N+1
-- que este proyecto ya ha pagado caro tres veces.

-- AlterTable
ALTER TABLE "Recomendacion"
  ADD COLUMN "valorEstimado" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "Recomendacion"
  ADD CONSTRAINT "Recomendacion_valor_no_negativo"
    CHECK ("valorEstimado" >= 0);

-- ── Índice ───────────────────────────────────────────────────────────────────
--
-- Para responder "qué acciones mueven más dinero", que es como se revisa una
-- corrida antes de autorizarla.
CREATE INDEX "idx_recomendacion_valor" ON "Recomendacion"("valorEstimado");
