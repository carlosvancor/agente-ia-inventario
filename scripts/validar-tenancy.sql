-- Validación de una base migrada a tenancy (FC-D1).
--
-- ============================================================================
-- QUÉ ES Y POR QUÉ ES UN .sql Y NO UN .ts
-- ============================================================================
--
-- Comprueba que una base que acaba de recibir las migraciones de tenancy quedó
-- como debía: sin filas sin organización, sin claves foráneas huérfanas, con
-- los índices únicos correctos y con los catálogos globales intactos.
--
-- Es un archivo SQL de SOLO SELECT, y eso es deliberado. Un script en
-- TypeScript tendría que abrir el cliente de Prisma, que lleva la extensión de
-- inquilino encima: esa extensión INYECTA `organizationId` en cada consulta,
-- así que una validación escrita con ella no podría ver las filas de otras
-- organizaciones — justo lo que hace falta comprobar. Y un script que puede
-- escribir es un script que algún día escribirá.
--
-- Aquí no hay INSERT, UPDATE, DELETE ni DDL. No puede estropear nada, ni
-- siquiera por accidente, ni siquiera contra la base equivocada.
--
-- ============================================================================
-- CÓMO SE EJECUTA
-- ============================================================================
--
--   docker exec -i <contenedor> sh -c 'psql -U "$POSTGRES_USER" -d <base> -f -' \
--     < scripts/validar-tenancy.sql
--
-- La base va como parámetro y nunca lleva credenciales: las expande el propio
-- contenedor, así que la contraseña no pasa por la línea de comandos —donde en
-- Windows la lee cualquier proceso del mismo usuario—.
--
-- ============================================================================
-- CÓMO SE LEE LA SALIDA
-- ============================================================================
--
-- Una línea por comprobación:  nombre | esperado | obtenido | PASA/FALLA
-- Cualquier FALLA invalida la migración. No hay avisos intermedios: o la base
-- quedó bien o no quedó bien.

\pset format unaligned
\pset fieldsep |
\pset tuples_only on

WITH
-- Las 15 tablas que la migración de tenancy convierte en tenant-scoped.
tenant(t) AS (VALUES
  ('Usuario'),('Sucursal'),('Producto'),('Inventario'),('MovimientoInventario'),
  ('Venta'),('Cliente'),('Proveedor'),('OrdenCompra'),('DetalleCompra'),
  ('CIMetrics'),('Alerta'),('Recomendacion'),('Traslado'),('AuditoriaEjecucion')
),

-- ── Filas sin organización ────────────────────────────────────────────────
--
-- Se recorre tabla por tabla con SQL dinámico envuelto en una función de
-- consulta: `query_to_xml` ejecuta un SELECT por tabla sin necesidad de
-- PL/pgSQL ni de permisos de escritura.
vacios AS (
  SELECT t,
         (xpath('/row/c/text()',
                query_to_xml(
                  format('SELECT count(*) AS c FROM %I WHERE "organizationId" = %L', t, ''),
                  false, true, '')
         ))[1]::text::bigint AS n
    FROM tenant
),

-- ── Claves foráneas huérfanas ─────────────────────────────────────────────
--
-- Una fila cuya organización no existe en "Organizacion". Las FK lo impiden,
-- pero comprobarlo es barato y detectaría una FK que no llegó a crearse.
huerfanas AS (
  SELECT t,
         (xpath('/row/c/text()',
                query_to_xml(
                  format('SELECT count(*) AS c FROM %I x WHERE NOT EXISTS (SELECT 1 FROM "Organizacion" o WHERE o.id = x."organizationId")', t),
                  false, true, '')
         ))[1]::text::bigint AS n
    FROM tenant
),

resultados(orden, comprobacion, esperado, obtenido) AS (

  -- ── Estructura ──────────────────────────────────────────────────────────
  SELECT 1, 'migraciones aplicadas', '24',
         (SELECT count(*)::text FROM _prisma_migrations WHERE finished_at IS NOT NULL)

  UNION ALL SELECT 2, 'tablas con organizationId', '17',
         (SELECT count(*)::text FROM information_schema.columns
           WHERE table_schema='public' AND column_name='organizationId')

  UNION ALL SELECT 3, 'las 15 tablas tenant tienen la columna NOT NULL', '15',
         (SELECT count(*)::text FROM information_schema.columns c
           JOIN tenant ON tenant.t = c.table_name
          WHERE c.table_schema='public' AND c.column_name='organizationId'
            AND c.is_nullable='NO')

  -- ── La organización dueña de lo que ya existía ──────────────────────────
  UNION ALL SELECT 4, 'existe la organizacion del piloto', '1',
         (SELECT count(*)::text FROM "Organizacion" WHERE id='org-piloto')

  UNION ALL SELECT 5, 'la organizacion del piloto esta activa', 'true',
         (SELECT coalesce(bool_and(activa),false)::text FROM "Organizacion" WHERE id='org-piloto')

  -- ── Sin filas huérfanas de inquilino ────────────────────────────────────
  UNION ALL SELECT 6, 'filas con organizationId vacio', '0',
         (SELECT coalesce(sum(n),0)::text FROM vacios)

  UNION ALL SELECT 7, 'filas cuya organizacion no existe', '0',
         (SELECT coalesce(sum(n),0)::text FROM huerfanas)

  -- ── Claves foráneas ─────────────────────────────────────────────────────
  UNION ALL SELECT 8, 'claves foraneas de organizationId', '17',
         (SELECT count(*)::text FROM pg_constraint
           WHERE contype='f' AND conname LIKE '%\_organizationId\_fkey')

  -- ── Índices únicos: los globales se fueron, los compuestos llegaron ─────
  UNION ALL SELECT 9, 'indices unicos GLOBALES que debian retirarse', '0',
         (SELECT count(*)::text FROM pg_indexes WHERE schemaname='public'
            AND indexname IN ('Sucursal_codigo_key','Producto_sku_key',
                              'Alerta_clave_key','Recomendacion_clave_key'))

  UNION ALL SELECT 10, 'indices unicos COMPUESTOS por organizacion', '4',
         (SELECT count(*)::text FROM pg_indexes WHERE schemaname='public'
            AND indexname IN ('Sucursal_organizationId_codigo_key',
                              'Producto_organizationId_sku_key',
                              'Alerta_organizationId_clave_key',
                              'Recomendacion_organizationId_clave_key'))

  -- ── Correspondencia externa ─────────────────────────────────────────────
  --
  -- Antes se exigía que estuviera VACÍA, y era correcto mientras el script solo
  -- miraba bases recién migradas: una migración no debe decidir quién ve qué
  -- datos. En cuanto la demo recibió su vínculo real (FC-D3), esa comprobación
  -- pasó a dar un FALLA por una base que estaba perfectamente bien.
  --
  -- Un aserto que falla sobre el estado correcto es peor que no tenerlo: la
  -- siguiente persona que lo vea en rojo aprenderá a ignorarlo.
  --
  -- Ahora se comprueba lo que de verdad importa, y vale para los dos estados:
  --
  --   sin vínculo   base recién migrada, todavía sin integrar. Válido.
  --   un vínculo    válido SOLO si está activo, es de un proveedor admitido,
  --                 es 1:1 y apunta a una organización interna ACTIVA.
  --
  -- Las cuatro condiciones se comprueban por separado a propósito: un único
  -- aserto agregado diría "algo va mal" sin decir qué, y esto se lee cuando
  -- algo ya ha ido mal.
  --
  -- Con cero vínculos todas se cumplen por vacuidad, que es justo lo que se
  -- quiere: no afirman que exista un vínculo, sino que si existe, es sano.
  UNION ALL SELECT 11, 'tabla de correspondencia externa', '1',
         (SELECT count(*)::text FROM information_schema.tables
           WHERE table_schema='public' AND table_name='OrganizacionExterna')

  UNION ALL SELECT 12, 'como mucho UNA correspondencia', 'true',
         (SELECT (count(*) <= 1)::text FROM "OrganizacionExterna")

  UNION ALL SELECT 13, 'toda correspondencia esta activa', 'true',
         (SELECT NOT EXISTS (
            SELECT 1 FROM "OrganizacionExterna" WHERE NOT activa))::text

  UNION ALL SELECT 14, 'toda correspondencia usa un proveedor admitido', 'true',
         (SELECT NOT EXISTS (
            SELECT 1 FROM "OrganizacionExterna" WHERE proveedor <> 'plataforma'))::text

  UNION ALL SELECT 15, 'toda correspondencia apunta a una organizacion ACTIVA', 'true',
         -- Un vínculo a una organización desactivada deja a alguien con acceso
         -- concedido a un inquilino que ya no debería atender a nadie.
         (SELECT NOT EXISTS (
            SELECT 1 FROM "OrganizacionExterna" oe
             WHERE NOT EXISTS (
               SELECT 1 FROM "Organizacion" o
                WHERE o.id = oe."organizationId" AND o.activa)))::text

  UNION ALL SELECT 16, 'cardinalidad 1:1 en los datos', 'true',
         -- Ni dos externos para una interna, ni dos internas para un externo.
         -- El índice único cubre lo primero; esto comprueba las filas reales,
         -- que es lo que se lee cuando se duda del índice.
         (SELECT NOT EXISTS (
            SELECT 1 FROM "OrganizacionExterna" GROUP BY "organizationId" HAVING count(*) > 1)
           AND NOT EXISTS (
            SELECT 1 FROM "OrganizacionExterna" GROUP BY "externalId" HAVING count(*) > 1))::text

  UNION ALL SELECT 17, 'cardinalidad 1:1 declarada en el indice', '1',
         (SELECT count(*)::text FROM pg_indexes WHERE schemaname='public'
            AND indexname='OrganizacionExterna_organizationId_key')

  -- ── Auditoría correlacionada ────────────────────────────────────────────
  UNION ALL SELECT 18, 'tabla AuditoriaConsulta', '1',
         (SELECT count(*)::text FROM information_schema.tables
           WHERE table_schema='public' AND table_name='AuditoriaConsulta')

  UNION ALL SELECT 19, 'AuditoriaEjecucion.correlationId', '1',
         (SELECT count(*)::text FROM information_schema.columns
           WHERE table_schema='public' AND table_name='AuditoriaEjecucion'
             AND column_name='correlationId')

  -- ── Catálogos globales: la migración NO debe tocarlos ───────────────────
  --
  -- Rol, Permiso y RolesPermisos son compartidos entre organizaciones y por eso
  -- no llevan organizationId. Si alguna apareciera con la columna, alguien
  -- habría convertido un catálogo en datos de inquilino sin decirlo.
  UNION ALL SELECT 20, 'catalogos globales SIN organizationId', '0',
         (SELECT count(*)::text FROM information_schema.columns
           WHERE table_schema='public' AND column_name='organizationId'
             AND table_name IN ('Rol','Permiso','RolesPermisos'))
)

SELECT comprobacion || '|' || esperado || '|' || obtenido || '|' ||
       CASE WHEN esperado = obtenido THEN 'PASA' ELSE 'FALLA' END
  FROM resultados
 ORDER BY orden;
