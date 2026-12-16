-- Bloque 1C — traslados entre sedes.
--
-- Escrita a mano, como el resto de migraciones de este proyecto: `prisma
-- migrate diff` ya propuso una vez borrar un índice con INCLUDE que estaba
-- puesto a propósito, y desde entonces no se usa para generar nada.
--
-- ── Qué representa esta tabla ────────────────────────────────────────────────
--
-- El documento del movimiento, no el movimiento. Las unidades que cambian de
-- sede las mueve `Inventario` y las registra el ledger; `Traslado` es la
-- cabecera que dice que esas dos escrituras son una sola operación. Sin ella,
-- una salida y una entrada quedarían como dos hechos sueltos que solo la
-- casualidad de la marca de tiempo relacionaría.
--
-- Los dos asientos del ledger apuntan aquí por `entidadTipo = 'TRASLADO'` y
-- `entidadId`, que existen desde el Bloque 1A para exactamente esto y ya tienen
-- su índice. Por eso NO se añade ninguna columna `trasladoId` a
-- `MovimientoInventario`: seria una segunda forma de decir lo mismo, y dos
-- formas se desincronizan.
--
-- ── Por qué `estado` es TEXT con CHECK y no un enum ──────────────────────────
--
-- Porque así lo fija el diseño aprobado del bloque. Un enum de PostgreSQL
-- obligaría a una migración para añadir un estado; el CHECK se cambia con un
-- ALTER. Para una máquina de estados que todavía va a crecer —hoy un traslado
-- es instantáneo, mañana puede tener tránsito real entre ciudades— la
-- flexibilidad compensa.
--
-- ── Por qué las FK son RESTRICT y no CASCADE ─────────────────────────────────
--
-- Un traslado es un asiento contable de mercancía. Borrar una sucursal o un
-- producto no puede llevarse por delante la prueba de que unas unidades se
-- movieron: si alguien intenta borrarlos, debe fallar y enterarse. Es lo
-- contrario de `Alerta`, que sí va en CASCADE porque una alerta es una opinión
-- del sistema sobre un producto, no un hecho ocurrido.

-- CreateTable
CREATE TABLE "Traslado" (
  "id"                SERIAL       NOT NULL,
  "estado"            TEXT         NOT NULL DEFAULT 'PENDIENTE',
  "sucursalOrigenId"  INTEGER      NOT NULL,
  "sucursalDestinoId" INTEGER      NOT NULL,
  "productoId"        INTEGER      NOT NULL,
  "cantidad"          INTEGER      NOT NULL,
  -- Por qué falló, cuando falló. Un traslado en FALLIDO sin motivo no se puede
  -- diagnosticar: obligaría a reconstruir a mano qué pasó aquella noche.
  "motivo"            TEXT,
  "actor"             TEXT         NOT NULL DEFAULT 'sistema',
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "Traslado_pkey" PRIMARY KEY ("id")
);

-- ── Invariantes que la base hace cumplir ─────────────────────────────────────
--
-- No son comprobaciones duplicadas del servicio: son la última línea. El
-- servicio valida para dar un error claro; esto impide que un bug, un script o
-- una consulta a mano dejen una fila imposible.
ALTER TABLE "Traslado"
  ADD CONSTRAINT "Traslado_estado_valido"
    CHECK ("estado" IN ('PENDIENTE', 'EN_PROGRESO', 'COMPLETADO', 'FALLIDO')),
  ADD CONSTRAINT "Traslado_cantidad_positiva"
    CHECK ("cantidad" > 0),
  -- Un traslado de una sede a sí misma no mueve nada y descuadraría el ledger
  -- con dos asientos que se anulan sobre la misma celda.
  ADD CONSTRAINT "Traslado_origen_distinto_destino"
    CHECK ("sucursalOrigenId" <> "sucursalDestinoId");

-- ── Índices ──────────────────────────────────────────────────────────────────
--
-- Los tres primeros sirven a la pregunta operativa "qué se movió desde/hacia
-- esta sede" y "dónde ha andado este producto". El de estado sirve al proceso:
-- buscar lo que quedó a medias sin recorrer la tabla entera.
CREATE INDEX "idx_traslado_origen"   ON "Traslado"("sucursalOrigenId");
CREATE INDEX "idx_traslado_destino"  ON "Traslado"("sucursalDestinoId");
CREATE INDEX "idx_traslado_producto" ON "Traslado"("productoId");
CREATE INDEX "idx_traslado_estado"   ON "Traslado"("estado");
-- Para el histórico por fecha, que es como se audita.
CREATE INDEX "idx_traslado_creado"   ON "Traslado"("createdAt");

-- ── Claves foráneas ──────────────────────────────────────────────────────────
ALTER TABLE "Traslado"
  ADD CONSTRAINT "Traslado_sucursalOrigenId_fkey"
    FOREIGN KEY ("sucursalOrigenId") REFERENCES "Sucursal"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "Traslado_sucursalDestinoId_fkey"
    FOREIGN KEY ("sucursalDestinoId") REFERENCES "Sucursal"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "Traslado_productoId_fkey"
    FOREIGN KEY ("productoId") REFERENCES "Producto"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
