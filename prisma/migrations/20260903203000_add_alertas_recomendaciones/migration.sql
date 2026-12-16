-- Centro de alertas y tablero de recomendaciones (Bloque 1B).
--
-- Escrita A MANO contra prisma/schema.prisma. No se uso `prisma migrate diff`:
-- este proyecto tiene SQL que Prisma no sabe expresar -el INCLUDE de
-- Venta_productoId_createdAt_idx y los CHECK del Bloque 1A- y `diff` los
-- interpreta como deriva y propone borrarlos. Comprobado: su primera salida
-- incluia un DROP INDEX que habria deshecho la optimizacion del Bloque P0-B.
--
-- Esta capa DETECTA y EXPLICA; no ejecuta nada. Ninguna fila de estas dos
-- tablas mueve stock.

-- ── Enums ────────────────────────────────────────────────────────────────────
CREATE TYPE "TipoAlerta" AS ENUM (
  'STOCK_CRITICO', 'STOCK_AGOTADO', 'STOCK_EXCESIVO', 'VENTAS_EN_CAIDA',
  'MARGEN_BAJO', 'CLIENTE_INACTIVO', 'RESERVA_ESTANCADA', 'CUARENTENA_PROLONGADA'
);

CREATE TYPE "SeveridadAlerta" AS ENUM ('CRITICA', 'ALTA', 'MEDIA', 'BAJA');

CREATE TYPE "EstadoAlerta" AS ENUM ('NUEVA', 'EN_PROCESO', 'RESUELTA', 'DESCARTADA');

CREATE TYPE "TipoRecomendacion" AS ENUM (
  'TRASLADO', 'REPOSICION', 'REVISION_PRECIO', 'LIQUIDAR_STOCK',
  'REACTIVAR_CLIENTE', 'LIBERAR_RESERVA', 'RESOLVER_CUARENTENA'
);

CREATE TYPE "EstadoRecomendacion" AS ENUM ('NUEVA', 'EN_PROCESO', 'APLICADA', 'DESCARTADA');

CREATE TYPE "ConfianzaRecomendacion" AS ENUM ('ALTA', 'MEDIA', 'BAJA');

-- ── Alerta ───────────────────────────────────────────────────────────────────
CREATE TABLE "Alerta" (
    "id"                SERIAL            NOT NULL,
    -- Huella determinista del problema. Es lo que evita que cada pasada del
    -- detector duplique todo: al reencontrar el mismo problema se ACTUALIZAN
    -- las cifras y se conserva el estado (el "ya la estoy atendiendo").
    "clave"             TEXT              NOT NULL,
    "tipo"              "TipoAlerta"      NOT NULL,
    "severidad"         "SeveridadAlerta" NOT NULL,
    "estado"            "EstadoAlerta"    NOT NULL DEFAULT 'NUEVA',
    -- Nulos segun el tipo: una alerta de stock lleva producto y sucursal; una
    -- de cliente inactivo lleva cliente y ninguna de las otras dos.
    "productoId"        INTEGER,
    "sucursalId"        INTEGER,
    "clienteId"         INTEGER,
    "causaRaiz"         TEXT              NOT NULL,
    "accionSugerida"    TEXT              NOT NULL,
    "impactoEstimado"   DOUBLE PRECISION  NOT NULL DEFAULT 0,
    "unidadesAfectadas" INTEGER           NOT NULL DEFAULT 0,
    -- Los numeros con los que se calculo, para poder auditar sin reconstruir.
    "evidencia"         JSONB             NOT NULL,
    "fechaDeteccion"    TIMESTAMP(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadaEn"     TIMESTAMP(3)      NOT NULL,
    "resueltaEn"        TIMESTAMP(3),
    "notas"             TEXT,

    CONSTRAINT "Alerta_pkey" PRIMARY KEY ("id")
);

-- ── Recomendacion ────────────────────────────────────────────────────────────
CREATE TABLE "Recomendacion" (
    "id"                SERIAL                   NOT NULL,
    "clave"             TEXT                     NOT NULL,
    "tipo"              "TipoRecomendacion"      NOT NULL,
    "estado"            "EstadoRecomendacion"    NOT NULL DEFAULT 'NUEVA',
    -- Puesto en el tablero del dia: 1 = lo primero que hay que mirar.
    -- `puntuacion` es el numero compuesto del que sale ese puesto.
    "prioridad"         INTEGER                  NOT NULL,
    "puntuacion"        DOUBLE PRECISION         NOT NULL,
    "productoId"        INTEGER,
    -- En un traslado, de donde sale y a donde va. En el resto, el destino es la
    -- sede afectada y el origen queda nulo.
    "sucursalOrigenId"  INTEGER,
    "sucursalDestinoId" INTEGER,
    "clienteId"         INTEGER,
    "cantidadSugerida"  INTEGER,
    -- Las cuatro preguntas que debe responder toda recomendacion para que
    -- alguien pueda decidir sin volver a los datos.
    "causaRaiz"         TEXT                     NOT NULL,
    "accion"            TEXT                     NOT NULL,
    "siNoSeActua"       TEXT                     NOT NULL,
    "alternativas"      TEXT                     NOT NULL,
    "impactoEstimado"   DOUBLE PRECISION         NOT NULL DEFAULT 0,
    "confianza"         "ConfianzaRecomendacion" NOT NULL,
    "evidencia"         JSONB                    NOT NULL,
    "alertaId"          INTEGER,
    "fechaGeneracion"   TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadaEn"     TIMESTAMP(3)             NOT NULL,
    "aplicadaEn"        TIMESTAMP(3),

    CONSTRAINT "Recomendacion_pkey" PRIMARY KEY ("id")
);

-- ── Unicidad ─────────────────────────────────────────────────────────────────
CREATE UNIQUE INDEX "Alerta_clave_key"        ON "Alerta"("clave");
CREATE UNIQUE INDEX "Recomendacion_clave_key" ON "Recomendacion"("clave");

-- ── Indices compuestos (los declarados en el schema) ─────────────────────────
CREATE INDEX "Alerta_estado_severidad_idx"  ON "Alerta"("estado", "severidad");
CREATE INDEX "Alerta_sucursalId_estado_idx" ON "Alerta"("sucursalId", "estado");
CREATE INDEX "Alerta_tipo_estado_idx"       ON "Alerta"("tipo", "estado");

CREATE INDEX "Recomendacion_estado_prioridad_idx"         ON "Recomendacion"("estado", "prioridad");
CREATE INDEX "Recomendacion_sucursalDestinoId_estado_idx" ON "Recomendacion"("sucursalDestinoId", "estado");
CREATE INDEX "Recomendacion_tipo_estado_idx"              ON "Recomendacion"("tipo", "estado");

-- ── Indices simples ──────────────────────────────────────────────────────────
-- Los compuestos de arriba solo sirven cuando el filtro cubre su PRIMERA
-- columna. Estos cubren las consultas que filtran por una sola: "todo lo del
-- producto X", "todo lo del cliente Y", "lo detectado hoy".
CREATE INDEX "idx_alerta_producto"  ON "Alerta"("productoId");
CREATE INDEX "idx_alerta_sucursal"  ON "Alerta"("sucursalId");
CREATE INDEX "idx_alerta_cliente"   ON "Alerta"("clienteId");
CREATE INDEX "idx_alerta_tipo"      ON "Alerta"("tipo");
CREATE INDEX "idx_alerta_severidad" ON "Alerta"("severidad");
CREATE INDEX "idx_alerta_estado"    ON "Alerta"("estado");
CREATE INDEX "idx_alerta_detectada" ON "Alerta"("fechaDeteccion");

CREATE INDEX "idx_recomendacion_producto"  ON "Recomendacion"("productoId");
CREATE INDEX "idx_recomendacion_tipo"      ON "Recomendacion"("tipo");
CREATE INDEX "idx_recomendacion_prioridad" ON "Recomendacion"("prioridad");
CREATE INDEX "idx_recomendacion_estado"    ON "Recomendacion"("estado");
CREATE INDEX "idx_recomendacion_generada"  ON "Recomendacion"("fechaGeneracion");
CREATE INDEX "idx_recomendacion_origen"    ON "Recomendacion"("sucursalOrigenId");
CREATE INDEX "idx_recomendacion_destino"   ON "Recomendacion"("sucursalDestinoId");
CREATE INDEX "idx_recomendacion_alerta"    ON "Recomendacion"("alertaId");

-- ── Claves foraneas ──────────────────────────────────────────────────────────
-- CASCADE hacia producto, sucursal y cliente: una alerta sobre algo que ya no
-- existe no es informacion, es ruido. SET NULL en `alertaId` porque la
-- recomendacion sigue siendo valida aunque la alerta que la origino se archive.
ALTER TABLE "Alerta" ADD CONSTRAINT "Alerta_productoId_fkey"
  FOREIGN KEY ("productoId") REFERENCES "Producto"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Alerta" ADD CONSTRAINT "Alerta_sucursalId_fkey"
  FOREIGN KEY ("sucursalId") REFERENCES "Sucursal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Alerta" ADD CONSTRAINT "Alerta_clienteId_fkey"
  FOREIGN KEY ("clienteId") REFERENCES "Cliente"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_alertaId_fkey"
  FOREIGN KEY ("alertaId") REFERENCES "Alerta"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_productoId_fkey"
  FOREIGN KEY ("productoId") REFERENCES "Producto"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_sucursalOrigenId_fkey"
  FOREIGN KEY ("sucursalOrigenId") REFERENCES "Sucursal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_sucursalDestinoId_fkey"
  FOREIGN KEY ("sucursalDestinoId") REFERENCES "Sucursal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Recomendacion" ADD CONSTRAINT "Recomendacion_clienteId_fkey"
  FOREIGN KEY ("clienteId") REFERENCES "Cliente"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Invariantes de contenido ─────────────────────────────────────────────────
-- Una alerta sin explicacion o con impacto negativo no es una alerta a medias:
-- es ruido que erosiona la confianza en todo el centro. La base lo impide.
ALTER TABLE "Alerta"
  ADD CONSTRAINT "Alerta_impacto_no_negativo"   CHECK ("impactoEstimado" >= 0),
  ADD CONSTRAINT "Alerta_unidades_no_negativas" CHECK ("unidadesAfectadas" >= 0),
  ADD CONSTRAINT "Alerta_causaRaiz_no_vacia"    CHECK (LENGTH(TRIM("causaRaiz")) > 0),
  ADD CONSTRAINT "Alerta_accion_no_vacia"       CHECK (LENGTH(TRIM("accionSugerida")) > 0),
  -- Toda alerta apunta a algo. Una sin producto, sin sucursal y sin cliente no
  -- se podria ni mostrar ni atender.
  ADD CONSTRAINT "Alerta_tiene_sujeto"
    CHECK ("productoId" IS NOT NULL OR "sucursalId" IS NOT NULL OR "clienteId" IS NOT NULL);

-- Los cuatro textos de explicabilidad son obligatorios y no vacios: son lo que
-- permite decidir sin volver a los datos.
ALTER TABLE "Recomendacion"
  ADD CONSTRAINT "Recomendacion_impacto_no_negativo"    CHECK ("impactoEstimado" >= 0),
  ADD CONSTRAINT "Recomendacion_puntuacion_no_negativa" CHECK ("puntuacion" >= 0),
  ADD CONSTRAINT "Recomendacion_prioridad_positiva"     CHECK ("prioridad" >= 1),
  ADD CONSTRAINT "Recomendacion_causaRaiz_no_vacia"     CHECK (LENGTH(TRIM("causaRaiz")) > 0),
  ADD CONSTRAINT "Recomendacion_accion_no_vacia"        CHECK (LENGTH(TRIM("accion")) > 0),
  ADD CONSTRAINT "Recomendacion_siNoSeActua_no_vacio"   CHECK (LENGTH(TRIM("siNoSeActua")) > 0),
  ADD CONSTRAINT "Recomendacion_alternativas_no_vacias" CHECK (LENGTH(TRIM("alternativas")) > 0),
  ADD CONSTRAINT "Recomendacion_cantidad_positiva"
    CHECK ("cantidadSugerida" IS NULL OR "cantidadSugerida" > 0),
  -- Un traslado a la misma sede de la que sale no es un traslado.
  ADD CONSTRAINT "Recomendacion_origen_distinto_destino"
    CHECK ("sucursalOrigenId" IS NULL OR "sucursalOrigenId" <> "sucursalDestinoId");
