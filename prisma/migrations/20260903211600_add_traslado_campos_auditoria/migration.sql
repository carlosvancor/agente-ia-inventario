-- Bloque 1D — traslados que necesitan que alguien diga que sí.
--
-- Escrita a mano. No se usa `prisma migrate diff`.
--
-- ── Qué resuelve ─────────────────────────────────────────────────────────────
--
-- Desde el Bloque 1C el ejecutor mueve mercancía sin preguntar. Para un
-- traslado de treinta unidades eso está bien. Para uno de veinte millones de
-- pesos, no: por encima de cierto valor, la decisión deja de ser operativa y
-- pasa a ser de negocio, y quien responde por ella tiene que poder verla antes
-- de que ocurra.
--
-- `valorEstimado` es lo que permite decidirlo ANTES de tocar nada, y también lo
-- que se suma para comprobar el tope de la corrida entera.
--
-- ── Por qué `valorEstimado` se guarda y no se calcula al vuelo ───────────────
--
-- Porque es cantidad × costo del producto EN EL MOMENTO del traslado, y el
-- costo del catálogo cambia. Recalcularlo mañana daría otra cifra y el
-- histórico de aprobaciones dejaría de cuadrar con lo que se aprobó. Es el
-- mismo motivo por el que `Venta.costoUnitario` es un snapshot desde el
-- Bloque 1A.
--
-- ── Por qué hay un estado nuevo, que no estaba en la lista del bloque ────────
--
-- La decisión 4 pide dejar el traslado "en estado PENDIENTE_APROBACION", y el
-- CHECK que creó el Bloque 1C solo admitía PENDIENTE, EN_PROGRESO, COMPLETADO
-- y FALLIDO. Sin ampliarlo, esa decisión no se puede cumplir: la base rechaza
-- la fila.
--
-- No vale reutilizar PENDIENTE. Ese estado significa "creado, aún no ejecutado"
-- y es el valor por defecto; si un traslado a la espera de una firma se
-- confundiera con uno recién creado, cualquier proceso que barra los pendientes
-- lo ejecutaría, que es justo lo que la aprobación existe para impedir.

-- AlterTable
ALTER TABLE "Traslado"
  ADD COLUMN "requiereAprobacion" BOOLEAN          NOT NULL DEFAULT false,
  ADD COLUMN "valorEstimado"      DOUBLE PRECISION NOT NULL DEFAULT 0;

-- ── El estado nuevo ──────────────────────────────────────────────────────────
--
-- Se reemplaza el CHECK en vez de añadir otro: dos CHECK sobre la misma columna
-- se cumplen a la vez, así que el viejo seguiría rechazando el valor nuevo.
ALTER TABLE "Traslado" DROP CONSTRAINT "Traslado_estado_valido";
ALTER TABLE "Traslado"
  ADD CONSTRAINT "Traslado_estado_valido"
    CHECK ("estado" IN ('PENDIENTE', 'PENDIENTE_APROBACION', 'EN_PROGRESO',
                        'COMPLETADO', 'FALLIDO')),
  -- Un valor negativo no significa nada y solo puede venir de un error de
  -- cálculo; dejarlo pasar falsearía la suma que controla el tope de la corrida.
  ADD CONSTRAINT "Traslado_valor_no_negativo"
    CHECK ("valorEstimado" >= 0);

-- ── Índice ───────────────────────────────────────────────────────────────────
--
-- La pregunta operativa es "qué está esperando mi firma", y son pocas filas
-- entre muchas. Parcial: solo indexa las que de verdad esperan aprobación, así
-- que ocupa casi nada y no penaliza las escrituras del caso normal.
CREATE INDEX "idx_traslado_aprobacion" ON "Traslado"("requiereAprobacion")
  WHERE "requiereAprobacion" = true;
