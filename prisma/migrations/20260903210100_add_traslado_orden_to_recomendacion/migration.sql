-- Bloque 1C — la recomendación apunta a lo que se hizo con ella.
--
-- Escrita a mano. No se usa `prisma migrate diff`.
--
-- ── Qué resuelve ─────────────────────────────────────────────────────────────
--
-- Hasta ahora una recomendación APLICADA decía que la acción se ejecutó, pero
-- no cuál fue el resultado. Con estos dos campos se puede ir de la acción
-- propuesta al documento que la materializó: al traslado que movió las unidades
-- o a la orden de compra que se emitió. Sin ellos, auditar "esta acción, ¿en
-- qué acabó?" obligaría a cruzar por fecha y producto y confiar en la suerte.
--
-- ── Por qué nullable y por qué SET NULL ──────────────────────────────────────
--
-- Nullable porque la inmensa mayoría de las recomendaciones no se ejecutan
-- nunca —una revisión de precio o la reactivación de un cliente no producen
-- ningún documento— y porque toda recomendación nace sin ejecutar.
--
-- SET NULL, y no CASCADE, porque el documento y la recomendación son cosas
-- distintas: si algún día se borra un traslado, la recomendación que lo propuso
-- sigue siendo un hecho que ocurrió. Perder el vínculo es aceptable; perder la
-- recomendación entera, no.
--
-- Los dos son excluyentes en la práctica —un TRASLADO produce traslado, una
-- REPOSICION produce orden— pero no se declara un CHECK que lo imponga: si más
-- adelante una reposición se resuelve trasladando primero lo que haya y
-- comprando el resto, esa restricción habría que quitarla.

-- AlterTable
ALTER TABLE "Recomendacion"
  ADD COLUMN "trasladoId"    INTEGER,
  ADD COLUMN "ordenCompraId" INTEGER;

-- ── Índices ──────────────────────────────────────────────────────────────────
--
-- Sirven a la pregunta inversa, que es la que hace quien audita: dado este
-- traslado o esta orden, ¿qué recomendación lo originó? Sin índice sería un
-- recorrido completo de la tabla por cada consulta.
CREATE INDEX "idx_recomendacion_traslado" ON "Recomendacion"("trasladoId");
CREATE INDEX "idx_recomendacion_orden"    ON "Recomendacion"("ordenCompraId");

-- ── Claves foráneas ──────────────────────────────────────────────────────────
ALTER TABLE "Recomendacion"
  ADD CONSTRAINT "Recomendacion_trasladoId_fkey"
    FOREIGN KEY ("trasladoId") REFERENCES "Traslado"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "Recomendacion_ordenCompraId_fkey"
    FOREIGN KEY ("ordenCompraId") REFERENCES "OrdenCompra"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
