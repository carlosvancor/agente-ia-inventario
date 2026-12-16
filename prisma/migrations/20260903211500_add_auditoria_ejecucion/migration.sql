-- Bloque 1D — registro de auditoría de las ejecuciones automáticas.
--
-- Escrita a mano. No se usa `prisma migrate diff`.
--
-- ── Por qué esta tabla, y por qué antes de seguir ────────────────────────────
--
-- Desde el Bloque 1C el sistema mueve mercancía solo. Hasta ahora, si mañana
-- aparecieran trescientas unidades en otra sede, la única forma de reconstruir
-- quién lo ordenó sería cruzar marcas de tiempo del ledger y adivinar. Esta
-- tabla responde la pregunta directamente: quién lanzó la corrida, cuándo,
-- en qué modo, qué se movió y qué falló.
--
-- El ledger dice QUÉ le pasó a cada unidad. Esto dice QUIÉN lo pidió y con qué
-- resultado global. Son preguntas distintas y por eso son tablas distintas.
--
-- ── Por qué `actorEmail` es NOT NULL y `actorId` no ──────────────────────────
--
-- Porque el registro tiene que seguir siendo legible cuando el usuario ya no
-- exista. `actorId` es la referencia viva, que se pone a NULL si alguien borra
-- la cuenta; `actorEmail` es el snapshot de texto que sobrevive, igual que
-- `MovimientoInventario.actor`. Una auditoría que pierde el nombre del
-- responsable al dar de baja a un empleado no sirve para auditar nada.
--
-- También cubre al propio sistema: una corrida programada se registra con un
-- identificador convencional y `actorId` nulo, sin necesidad de inventar un
-- usuario ficticio en la tabla de cuentas.
--
-- ── Por qué `modo` incluye SIMULACION ────────────────────────────────────────
--
-- Porque una simulación también es una consulta al sistema que alguien hizo, y
-- saber quién estuvo probando qué antes de una ejecución real es exactamente el
-- contexto que hace falta cuando algo sale mal.
--
-- ── Por qué no se borra al recargar el dataset ───────────────────────────────
--
-- No entra en `ORDEN_BORRADO` de los seeds a propósito. Un registro de
-- auditoría que desaparece cuando se vuelven a sembrar los datos es lo contrario
-- de un registro de auditoría. No tiene claves foráneas hacia productos ni
-- sedes, así que sobrevive a una recarga sin quedar huérfano.

-- CreateTable
CREATE TABLE "AuditoriaEjecucion" (
  "id"                  SERIAL           NOT NULL,

  -- Quién. La referencia y el snapshot, por lo dicho arriba.
  "actorId"             INTEGER,
  "actorEmail"          TEXT             NOT NULL,

  -- Cuándo. `fechaFin` es nula mientras la corrida está en curso: si un proceso
  -- muere a mitad, queda una fila abierta, y esa fila abierta ES la señal.
  "fechaInicio"         TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "fechaFin"            TIMESTAMP(3),

  "modo"                TEXT             NOT NULL,

  "trasladosEjecutados" INTEGER          NOT NULL DEFAULT 0,
  "trasladosFallidos"   INTEGER          NOT NULL DEFAULT 0,
  "ordenesCreadas"      INTEGER          NOT NULL DEFAULT 0,
  "ordenesFallidas"     INTEGER          NOT NULL DEFAULT 0,

  -- Valor en pesos de lo que se movió. Es lo que se compara contra los límites,
  -- y lo primero que mira quien revisa una corrida.
  "valorTotalMovido"    DOUBLE PRECISION NOT NULL DEFAULT 0,

  "estado"              TEXT             NOT NULL DEFAULT 'EXITOSO',
  -- El mensaje del fallo, cuando lo hubo. Un FALLIDO sin motivo obliga a
  -- reconstruir a mano qué pasó aquella noche.
  "error"               TEXT,

  CONSTRAINT "AuditoriaEjecucion_pkey" PRIMARY KEY ("id")
);

-- ── Invariantes que la base hace cumplir ─────────────────────────────────────
--
-- El servicio también valida, para dar un error claro. Esto es la última línea:
-- impide que un bug o una consulta a mano dejen una fila imposible.
ALTER TABLE "AuditoriaEjecucion"
  ADD CONSTRAINT "AuditoriaEjecucion_modo_valido"
    CHECK ("modo" IN ('SIMULACION', 'REAL')),
  ADD CONSTRAINT "AuditoriaEjecucion_estado_valido"
    CHECK ("estado" IN ('EXITOSO', 'FALLIDO', 'PARCIAL')),
  -- Un conteo negativo no significa nada y solo puede venir de un error.
  ADD CONSTRAINT "AuditoriaEjecucion_conteos_no_negativos"
    CHECK ("trasladosEjecutados" >= 0 AND "trasladosFallidos" >= 0
       AND "ordenesCreadas" >= 0 AND "ordenesFallidas" >= 0
       AND "valorTotalMovido" >= 0),
  -- El email es obligatorio, así que tampoco puede ser una cadena vacía: eso
  -- cumpliría el NOT NULL sin identificar a nadie.
  ADD CONSTRAINT "AuditoriaEjecucion_actor_identificado"
    CHECK (LENGTH(TRIM("actorEmail")) > 0),
  -- Una corrida no puede terminar antes de empezar.
  ADD CONSTRAINT "AuditoriaEjecucion_fin_despues_de_inicio"
    CHECK ("fechaFin" IS NULL OR "fechaFin" >= "fechaInicio");

-- ── Índices ──────────────────────────────────────────────────────────────────
--
-- Las tres preguntas que se le hacen a un registro de auditoría: qué hizo esta
-- persona, qué pasó en estas fechas, y qué corridas fallaron.
CREATE INDEX "idx_auditoria_actor"  ON "AuditoriaEjecucion"("actorId");
CREATE INDEX "idx_auditoria_fecha"  ON "AuditoriaEjecucion"("fechaInicio");
CREATE INDEX "idx_auditoria_estado" ON "AuditoriaEjecucion"("estado");
-- Y la cuarta, la más frecuente en la práctica: las últimas corridas reales,
-- separadas de las pruebas.
CREATE INDEX "idx_auditoria_modo_fecha" ON "AuditoriaEjecucion"("modo", "fechaInicio");

-- ── Clave foránea ────────────────────────────────────────────────────────────
--
-- SET NULL: dar de baja a un empleado no puede borrar el registro de lo que
-- hizo. El correo queda como snapshot.
ALTER TABLE "AuditoriaEjecucion"
  ADD CONSTRAINT "AuditoriaEjecucion_actorId_fkey"
    FOREIGN KEY ("actorId") REFERENCES "Usuario"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
