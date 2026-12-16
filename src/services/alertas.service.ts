import { Prisma, TipoAlerta, EstadoAlerta } from "@prisma/client";
import { prisma } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";
import { AppError } from "../utils/errors";
import {
  UMBRALES,
  type UmbralesAlertas,
  type Severidad,
  severidadPorImpacto,
  pesos,
  dosDecimales,
} from "./lib/alertas.config";

/**
 * Centro de alertas: detecta problemas, los explica y propone una acción.
 *
 * ── Lo que este servicio NO hace ─────────────────────────────────────────────
 *
 * No mueve stock, no crea traslados, no compra nada. Escribe en `Alerta` y en
 * ningún otro sitio. La ejecución es del Bloque 1C, y esa separación es
 * deliberada: una capa que detecta y a la vez actúa es una capa en la que no se
 * puede confiar sin revisar cada regla.
 *
 * ── Por qué toda la detección va en SQL ──────────────────────────────────────
 *
 * Son 225.000 celdas de inventario y más de 180.000 ventas. Traerlas a Node
 * para filtrarlas con un bucle es el error que costó 17 segundos en
 * `/api/reportes/inventario` y 5 en el ejecutivo. Cada detector clasifica,
 * ordena y recorta dentro de la consulta, antes de devolver nada.
 *
 * ── Por qué hay un límite por regla ──────────────────────────────────────────
 *
 * En el ensayo hay más de veinte mil celdas sin unidades disponibles. Emitir
 * veinte mil alertas no es informar, es trasladar el problema en otro formato.
 * Cada detector devuelve las de mayor impacto hasta `limitePorRegla`.
 */

// ── Tipos ────────────────────────────────────────────────────────────────────

/** Lo que produce un detector antes de tocar la base. */
export interface AlertaDetectada {
  clave: string;
  tipo: TipoAlerta;
  severidad: Severidad;
  productoId: number | null;
  sucursalId: number | null;
  clienteId: number | null;
  causaRaiz: string;
  accionSugerida: string;
  impactoEstimado: number;
  unidadesAfectadas: number;
  evidencia: Prisma.InputJsonValue;
}

export interface ResumenDeteccion {
  detectadas: number;
  nuevas: number;
  actualizadas: number;
  reabiertas: number;
  /** Alertas que se apagaron solas porque el problema dejó de existir. */
  cerradas: number;
  porTipo: Record<string, number>;
  /**
   * Reglas que no se evaluaron por falta de costos históricos, con la cobertura
   * que encontraron. Vacío cuando todo se pudo calcular.
   */
  omitidasPorCobertura?: { regla: string; motivo: string; coberturaPct: number }[];
}

// ── Política de margen sin costo histórico ───────────────────────────────────
//
// `Venta.costoUnitario` es el snapshot del costo en el momento de vender, y lo
// introdujo el Bloque 1A. Las ventas anteriores no lo tienen, y en una base sin
// regenerar pueden ser el 100 %.
//
// La regla es una sola y no admite excepciones: si falta el costo, NO hay
// margen. No se sustituye por cero —eso convierte el margen en la venta
// entera—, ni por el costo actual del catálogo —eso reescribe el margen de
// meses cerrados cada vez que alguien cambia un precio—. Se declara que no se
// puede calcular y se dice por qué.
//
// El umbral es 1: cobertura total. Con menos, la cifra sería una muestra
// presentada como si fuera el conjunto, que es la clase de error que nadie
// detecta mirando el resultado.
export const COBERTURA_COSTO_MINIMA = 1;

/** Motivo que se registra cuando una regla de margen no puede pronunciarse. */
export const SIN_COBERTURA = "SIN_COBERTURA_COSTO";

/** Estados desde los que una alerta se considera "abierta". */
const ABIERTOS: EstadoAlerta[] = ["NUEVA", "EN_PROCESO"];

/**
 * Estados desde los que una alerta vuelve a NUEVA si el problema reaparece.
 *
 * EN_PROCESO no está y no puede estar: si alguien la está atendiendo, el
 * detector no tiene por qué devolverla al principio de la cola.
 */
const CERRADOS: EstadoAlerta[] = ["RESUELTA", "DESCARTADA", "NO_APLICA"];

/** Fecha en formato corto para los textos de las transiciones. */
const hoy = () => new Date().toISOString().slice(0, 10);

/**
 * Antepone una línea a las notas conservando lo que hubiera escrito una
 * persona. Solo se llama en las transiciones, nunca en una actualización
 * normal: si se llamara en cada pasada, las notas crecerían sin fin.
 */
const anteponer = (linea: string, previas: string | null) =>
  previas && previas.trim().length > 0 ? `${linea} ${previas}` : linea;

/** Deja la evidencia como objeto para poder anotarle la transición. */
const comoObjeto = (ev: unknown): Record<string, unknown> =>
  ev !== null && typeof ev === "object" && !Array.isArray(ev)
    ? { ...(ev as Record<string, unknown>) }
    : {};

/**
 * Recorta a las de mayor impacto SIN perder de vista las que ya tienen alerta.
 *
 * Este detalle es la diferencia entre un cierre automático correcto y uno que
 * borra problemas reales. Si una regla encuentra mil quinientos casos y solo
 * puede emitir doscientos, los mil trescientos restantes no aparecen en el
 * resultado; sin esta salvedad, el cierre automático los leería como
 * "desaparecidos" y apagaría alertas de problemas que siguen ahí.
 *
 * Así que el recorte limita cuántas alertas NUEVAS se crean, pero nunca deja
 * fuera una que ya existe: esas vuelven siempre, y su ausencia pasa a
 * significar de verdad que el problema terminó.
 */
async function recortar(
  candidatas: AlertaDetectada[],
  limite: number,
): Promise<AlertaDetectada[]> {
  const ordenadas = [...candidatas].sort(
    (a, b) => b.impactoEstimado - a.impactoEstimado,
  );
  if (ordenadas.length <= limite) return ordenadas;

  const sobrantes = ordenadas.slice(limite);
  const yaConocidas = await prisma.alerta.findMany({
    where: { clave: { in: sobrantes.map((a) => a.clave) } },
    select: { clave: true },
  });
  const conservar = new Set(yaConocidas.map((x) => x.clave));
  return [
    ...ordenadas.slice(0, limite),
    ...sobrantes.filter((a) => conservar.has(a.clave)),
  ];
}

// ── Persistencia ─────────────────────────────────────────────────────────────

/**
 * Guarda lo detectado y apaga lo que ya no aparece.
 *
 * ── Las cuatro transiciones ──────────────────────────────────────────────────
 *
 *   no existía  + se detecta        → se crea como NUEVA
 *   NUEVA       + se detecta        → se refrescan sus cifras
 *   EN_PROCESO  + se detecta        → se refrescan sus cifras, NO su estado
 *   cerrada     + se detecta        → vuelve a NUEVA, anotando que reapareció
 *   NUEVA       + ya no se detecta  → pasa a NO_APLICA, anotando que se apagó
 *   EN_PROCESO  + ya no se detecta  → NO se toca
 *
 * ── Por qué EN_PROCESO nunca se cierra sola ─────────────────────────────────
 *
 * Porque alguien la está atendiendo, y puede estar a mitad del traslado que
 * hace desaparecer el problema. Cerrársela por debajo le quitaría de la bandeja
 * el trabajo que acaba de hacer, sin dejar constancia de que lo hizo. Que la
 * cierre esa persona.
 *
 * ── Por qué hace falta `tiposEvaluados` ─────────────────────────────────────
 *
 * Una regla que no encuentra nada no aporta ninguna clave a la lista, así que
 * por su ausencia no se distingue de una regla que no se ejecutó. Sin saber
 * qué reglas se barrieron de verdad, cerrar por ausencia apagaría todas las
 * alertas de las reglas que no corrieron.
 */
export async function guardarAlertas(
  detectadas: AlertaDetectada[],
  tiposEvaluados: TipoAlerta[] = [],
): Promise<ResumenDeteccion> {
  const resumen: ResumenDeteccion = {
    detectadas: detectadas.length,
    nuevas: 0,
    actualizadas: 0,
    reabiertas: 0,
    cerradas: 0,
    porTipo: {},
  };
  for (const a of detectadas) {
    resumen.porTipo[a.tipo] = (resumen.porTipo[a.tipo] ?? 0) + 1;
  }

  const clavesDetectadas = detectadas.map((a) => a.clave);

  // Una sola consulta para saber cuáles ya existen. Preguntar clave por clave
  // serían cientos de idas y vueltas para responder algo que cabe en un `IN`,
  // y es exactamente el patrón que ya costó caro en los reportes.
  const previas = detectadas.length
    ? await prisma.alerta.findMany({
        where: { clave: { in: clavesDetectadas } },
        select: { id: true, clave: true, estado: true, notas: true, evidencia: true },
      })
    : [];
  const porClave = new Map(previas.map((x) => [x.clave, x]));

  const nuevas = detectadas.filter((a) => !porClave.has(a.clave));
  if (nuevas.length) {
    await prisma.alerta.createMany({ data: nuevas });
    resumen.nuevas = nuevas.length;
  }

  // Las actualizaciones van una a una: cada fila lleva valores distintos y
  // Prisma no tiene un update masivo con datos por fila. Van en tandas para no
  // abrir cientos de promesas contra el pool de conexiones a la vez.
  const TANDA = 25;
  const existentes = detectadas.filter((a) => porClave.has(a.clave));
  for (let i = 0; i < existentes.length; i += TANDA) {
    await Promise.all(
      existentes.slice(i, i + TANDA).map((a) => {
        const previa = porClave.get(a.clave)!;
        const reaparece = CERRADOS.includes(previa.estado);
        if (reaparece) resumen.reabiertas++;
        else resumen.actualizadas++;

        const evidencia = comoObjeto(a.evidencia);
        if (reaparece) {
          evidencia.reaparecio = { fecha: hoy(), estadoAnterior: previa.estado };
        }

        return prisma.alerta.update({
          where: { id: previa.id },
          data: {
            severidad: a.severidad,
            causaRaiz: a.causaRaiz,
            accionSugerida: a.accionSugerida,
            impactoEstimado: a.impactoEstimado,
            unidadesAfectadas: a.unidadesAfectadas,
            evidencia: evidencia as Prisma.InputJsonValue,
            ...(reaparece
              ? {
                  estado: "NUEVA" as const,
                  resueltaEn: null,
                  notas: anteponer(
                    `Problema reapareció el ${hoy()} (estaba en ${previa.estado}).`,
                    previa.notas,
                  ),
                }
              : {}),
          },
        });
      }),
    );
  }

  // ── Cierre por desaparición ──────────────────────────────────────────────
  //
  // Solo de las reglas que se barrieron en esta pasada, y solo de las que
  // nadie ha tocado todavía.
  if (tiposEvaluados.length) {
    const desaparecidas = await prisma.alerta.findMany({
      where: {
        tipo: { in: tiposEvaluados },
        estado: "NUEVA",
        ...(clavesDetectadas.length ? { clave: { notIn: clavesDetectadas } } : {}),
      },
      select: { id: true, notas: true, evidencia: true },
    });

    for (let i = 0; i < desaparecidas.length; i += TANDA) {
      await Promise.all(
        desaparecidas.slice(i, i + TANDA).map((x) => {
          const evidencia = comoObjeto(x.evidencia);
          evidencia.cierreAutomatico = {
            fecha: hoy(),
            motivo: "la regla dejó de detectar el problema",
          };
          return prisma.alerta.update({
            where: { id: x.id },
            data: {
              estado: "NO_APLICA",
              evidencia: evidencia as Prisma.InputJsonValue,
              notas: anteponer(
                `Problema resuelto automáticamente el ${hoy()}: dejó de detectarse.`,
                x.notas,
              ),
            },
          });
        }),
      );
    }
    resumen.cerradas = desaparecidas.length;
  }

  return resumen;
}

// ── Detectores de stock ──────────────────────────────────────────────────────

interface FilaStock {
  tipo: "STOCK_AGOTADO" | "STOCK_CRITICO" | "STOCK_EXCESIVO";
  productoId: number;
  sucursalId: number;
  sku: string;
  sucursal: string;
  disponible: number;
  cantidad: number;
  costo: number;
  margenUnitario: number;
  unidadesVendidas: number;
  diaria: number;
  diasCobertura: number;
  unidades: number;
  impacto: number;
}

/**
 * Stock agotado, crítico y excesivo, en una sola consulta.
 *
 * ── Por qué clasifica el SQL y no JavaScript ─────────────────────────────────
 *
 * Los tres casos miran la misma relación —lo que hay frente a lo que se
 * vende—, así que separarlos sería recorrer 225.000 celdas tres veces para
 * responder a la misma pregunta. Pero además la clasificación, el impacto y el
 * recorte se hacen DENTRO de la consulta: la primera versión traía a Node las
 * doscientas mil celdas con existencias para filtrarlas allí, que es
 * exactamente el error que costó diecisiete segundos en el reporte de
 * inventario.
 *
 * Lo que cruza la red son, como mucho, tres veces `limitePorRegla` filas: las
 * de mayor impacto de cada tipo. El desempate por (producto, sucursal) está
 * para que dos ejecuciones seguidas devuelvan lo mismo aunque el plan cambie.
 *
 * ── Por qué solo mira celdas con demanda ─────────────────────────────────────
 *
 * Sin ventas recientes no hay ni cobertura que calcular ni pérdida que
 * estimar. Una celda parada con existencias no es un problema de stock: es
 * catálogo muerto, y eso lo dirá el informe de rotación, no una alerta.
 */
export async function generarAlertasStock(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  // La extensión de tenancy no llega a las consultas crudas: el filtro va
  // escrito. Se acota en CADA tabla con inquilino, no solo en la primera —un
  // JOIN sin filtro reintroduce las filas ajenas por la puerta de al lado.
  const org = orgParaSql("generarAlertasStock");

  const filas = await prisma.$queryRaw<FilaStock[]>`
    WITH demanda AS (
      SELECT v."productoId", v."sucursalId", SUM(v.cantidad)::numeric AS unidades
      FROM "Venta" v
      WHERE v."createdAt" >= NOW() - (${cfg.ventanaDemandaDias} || ' days')::interval
        AND v."organizationId" = ${org}
      GROUP BY 1, 2
    ),
    base AS (
      SELECT i."productoId",
             i."sucursalId",
             p.sku,
             s.nombre                                  AS sucursal,
             (i.cantidad - i.reservada - i.cuarentena) AS disponible,
             i.cantidad,
             p.costo,
             GREATEST(p.precio - p.costo, 0)           AS "margenUnitario",
             d.unidades                                AS vendidas,
             d.unidades / ${cfg.ventanaDemandaDias}::numeric AS diaria
      FROM "Inventario" i
      JOIN "Producto" p ON p.id = i."productoId" AND p."organizationId" = ${org}
      JOIN "Sucursal" s ON s.id = i."sucursalId" AND s."organizationId" = ${org}
      JOIN demanda d
        ON d."productoId" = i."productoId" AND d."sucursalId" = i."sucursalId"
      WHERE d.unidades > 0
        AND i."organizationId" = ${org}
    ),
    clasificada AS (
      SELECT b.*,
             CASE
               WHEN b.disponible <= 0 THEN 'STOCK_AGOTADO'
               WHEN b.disponible / b.diaria < ${cfg.diasCoberturaMinima} THEN 'STOCK_CRITICO'
               WHEN b.disponible / b.diaria > ${cfg.diasCoberturaExcesiva} THEN 'STOCK_EXCESIVO'
             END AS tipo,
             CASE WHEN b.disponible <= 0 THEN 0
                  ELSE b.disponible / b.diaria END AS "diasCobertura",
             -- Unidades en juego según el caso: lo que se dejará de vender, lo
             -- que falta para el mínimo, o lo que sobra por encima del máximo.
             CASE
               WHEN b.disponible <= 0
                 THEN CEIL(b.diaria * ${cfg.diasReposicion})
               WHEN b.disponible / b.diaria < ${cfg.diasCoberturaMinima}
                 THEN CEIL(b.diaria * ${cfg.diasCoberturaMinima} - b.disponible)
               ELSE FLOOR(b.disponible - b.diaria * ${cfg.diasCoberturaExcesiva})
             END AS unidades
      FROM base b
    ),
    "conImpacto" AS (
      SELECT c.*,
             CASE WHEN c.tipo = 'STOCK_EXCESIVO'
                  THEN c.unidades * c.costo
                  ELSE c.unidades * c."margenUnitario"
             END AS impacto
      FROM clasificada c
      WHERE c.tipo IS NOT NULL AND c.unidades > 0
    ),
    ordenada AS (
      SELECT ci.*,
             ROW_NUMBER() OVER (
               PARTITION BY ci.tipo
               ORDER BY ci.impacto DESC, ci."productoId", ci."sucursalId"
             ) AS puesto
      FROM "conImpacto" ci
      -- Un sobrestock barato no merece una alerta: sería ruido con forma de
      -- aviso. Los quiebres sí importan aunque el margen sea pequeño.
      WHERE ci.tipo <> 'STOCK_EXCESIVO'
         OR ci.unidades * ci.costo >= ${cfg.valorMinimoSobrestock}
    )
    SELECT tipo,
           "productoId",
           "sucursalId",
           sku,
           sucursal,
           disponible::int          AS disponible,
           cantidad::int            AS cantidad,
           costo::float8            AS costo,
           "margenUnitario"::float8 AS "margenUnitario",
           vendidas::int            AS "unidadesVendidas",
           diaria::float8           AS diaria,
           "diasCobertura"::float8  AS "diasCobertura",
           unidades::int            AS unidades,
           impacto::float8          AS impacto
    FROM ordenada o
    -- El límite acota cuántas alertas NUEVAS se crean, pero una celda que ya
    -- tiene alerta vuelve siempre, esté en el puesto que esté. Sin esto, un
    -- problema que cae del puesto 200 al 201 se leería como desaparecido y el
    -- cierre automático apagaría una alerta perfectamente viva.
    WHERE o.puesto <= ${cfg.limitePorRegla}
       OR EXISTS (
            SELECT 1 FROM "Alerta" a
            WHERE a.clave = o.tipo || ':' || o."productoId" || ':' || o."sucursalId"
          )
    ORDER BY tipo, impacto DESC
  `;

  return filas.map((f): AlertaDetectada => {
    const comun = {
      clave: `${f.tipo}:${f.productoId}:${f.sucursalId}`,
      tipo: f.tipo,
      productoId: f.productoId,
      sucursalId: f.sucursalId,
      clienteId: null,
      impactoEstimado: dosDecimales(f.impacto),
      unidadesAfectadas: f.unidades,
    };

    if (f.tipo === "STOCK_AGOTADO") {
      return {
        ...comun,
        severidad: severidadPorImpacto(comun.impactoEstimado, true),
        causaRaiz:
          `${f.sku} está en cero en ${f.sucursal}, pero vendió ${f.unidadesVendidas} unidades ` +
          `en los últimos ${cfg.ventanaDemandaDias} días (${f.diaria.toFixed(1)}/día). ` +
          `Cada día sin reponer son ventas que se pierden.`,
        accionSugerida:
          `Reponer al menos ${Math.ceil(f.diaria * cfg.diasCoberturaMinima)} unidades de ${f.sku} ` +
          `en ${f.sucursal}, por traslado desde otra sede o por compra.`,
        evidencia: {
          disponible: f.disponible,
          fisico: f.cantidad,
          unidadesVendidas: f.unidadesVendidas,
          demandaDiaria: +f.diaria.toFixed(3),
          margenUnitario: dosDecimales(f.margenUnitario),
          diasReposicion: cfg.diasReposicion,
          formula: "demandaDiaria * diasReposicion * margenUnitario",
        },
      };
    }

    if (f.tipo === "STOCK_CRITICO") {
      return {
        ...comun,
        severidad: severidadPorImpacto(
          comun.impactoEstimado,
          f.diasCobertura < cfg.diasReposicion,
        ),
        causaRaiz:
          `${f.sku} tiene ${f.disponible} unidades disponibles en ${f.sucursal} y vende ` +
          `${f.diaria.toFixed(1)} al día: se agota en ${f.diasCobertura.toFixed(1)} días, ` +
          `por debajo de los ${cfg.diasCoberturaMinima} de margen.`,
        accionSugerida:
          `Reponer ${f.unidades} unidades de ${f.sku} en ${f.sucursal} antes de ` +
          `${Math.floor(f.diasCobertura)} días.`,
        evidencia: {
          disponible: f.disponible,
          demandaDiaria: +f.diaria.toFixed(3),
          diasCobertura: +f.diasCobertura.toFixed(1),
          umbralDias: cfg.diasCoberturaMinima,
          margenUnitario: dosDecimales(f.margenUnitario),
          formula: "(demandaDiaria * diasCoberturaMinima - disponible) * margenUnitario",
        },
      };
    }

    return {
      ...comun,
      severidad: severidadPorImpacto(comun.impactoEstimado),
      causaRaiz:
        `${f.sku} tiene ${f.disponible} unidades en ${f.sucursal} para una demanda de ` +
        `${f.diaria.toFixed(2)} al día: ${Math.round(f.diasCobertura)} días de cobertura. ` +
        `Hay ${pesos(comun.impactoEstimado)} inmovilizados en exceso.`,
      accionSugerida:
        `Trasladar o liquidar ${f.unidades} unidades de ${f.sku} desde ${f.sucursal}.`,
      evidencia: {
        disponible: f.disponible,
        demandaDiaria: +f.diaria.toFixed(3),
        diasCobertura: Math.round(f.diasCobertura),
        umbralDias: cfg.diasCoberturaExcesiva,
        exceso: f.unidades,
        costoUnitario: f.costo,
        formula: "(disponible - demandaDiaria * diasCoberturaExcesiva) * costo",
      },
    };
  });
}

// ── Ventas en caída ──────────────────────────────────────────────────────────

interface FilaTendencia {
  sucursalId: number;
  sucursal: string;
  actual: number;
  previo: number;
  /** Margen SOLO de las ventas que traen costo. Nunca mezcla las que no. */
  margenActual: number;
  /** Facturación de esas mismas ventas. Es el denominador honesto de la tasa. */
  actualConCosto: number;
}

/**
 * Ventas en caída, por sucursal.
 *
 * Se compara la ventana reciente con la inmediatamente anterior. Se hace a
 * nivel de SEDE y no de producto a propósito: una caída de un SKU suelto suele
 * ser ruido estadístico, mientras que la de una sede entera es una señal que
 * alguien debe mirar hoy.
 */
export async function generarAlertasVentas(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  const org = orgParaSql("generarAlertasTendencia");

  const filas = await prisma.$queryRaw<FilaTendencia[]>`
    SELECT s.id                                   AS "sucursalId",
           s.nombre                               AS sucursal,
           COALESCE(SUM(v.total) FILTER (
             WHERE v."createdAt" >= NOW() - (${cfg.ventanaTendenciaDias} || ' days')::interval
           ), 0)                                  AS actual,
           COALESCE(SUM(v.total) FILTER (
             WHERE v."createdAt" >= NOW() - (${cfg.ventanaTendenciaDias * 2} || ' days')::interval
               AND v."createdAt" <  NOW() - (${cfg.ventanaTendenciaDias} || ' days')::interval
           ), 0)                                  AS previo,
           COALESCE(SUM(v.total - v."costoUnitario" * v.cantidad) FILTER (
             WHERE v."createdAt" >= NOW() - (${cfg.ventanaTendenciaDias} || ' days')::interval
               AND v."costoUnitario" IS NOT NULL
           ), 0)                                  AS "margenActual",
           COALESCE(SUM(v.total) FILTER (
             WHERE v."createdAt" >= NOW() - (${cfg.ventanaTendenciaDias} || ' days')::interval
               AND v."costoUnitario" IS NOT NULL
           ), 0)                                  AS "actualConCosto"
    FROM "Sucursal" s
    -- El filtro del LEFT JOIN va en el ON y NO en un WHERE: en un WHERE
    -- convertiría el LEFT en un INNER y se perderían las sedes sin ventas, que
    -- son justo las que interesan a una alerta de tendencia.
    LEFT JOIN "Venta" v
      ON v."sucursalId" = s.id AND v."organizationId" = ${org}
    WHERE s."organizationId" = ${org}
    GROUP BY s.id, s.nombre
  `;

  const salida: AlertaDetectada[] = [];
  for (const f of filas) {
    if (f.previo <= 0) continue; // sin base de comparación no hay tendencia
    const caida = (f.previo - f.actual) / f.previo;
    if (caida < cfg.caidaMinima) continue;

    // ── Lo que se deja de ganar si la caída se mantiene otra ventana igual ──
    //
    // La tasa de margen se calcula SOLO sobre las ventas que traen costo, y su
    // denominador son esas mismas ventas. Antes se dividía entre la facturación
    // completa y el numerador trataba el costo ausente como cero: si ninguna
    // venta tenía snapshot —el caso de la demo entera— la tasa salía 1,0, o sea
    // un margen del 100 %, y el impacto proyectado era la caída íntegra de
    // facturación. Una cifra inventada con apariencia de cálculo.
    // Sin facturación reciente no hay nada que distorsionar: cobertura plena,
    // igual que en `coberturaCosto`. El impacto saldrá 0 de todos modos, porque
    // la tasa no tiene de dónde salir.
    const cobertura = f.actual > 0 ? f.actualConCosto / f.actual : 1;
    const hayCobertura = cobertura >= COBERTURA_COSTO_MINIMA;
    const tasaMargen = f.actualConCosto > 0 ? f.margenActual / f.actualConCosto : 0;

    // Sin cobertura suficiente no se finge un margen: se cambia de métrica y se
    // dice cuál se usó. La caída de FACTURACIÓN es un dato real y comprobable;
    // llamarla margen sería mentir, y callarla perdería una alerta legítima.
    const impacto = dosDecimales(
      Math.max(0, (f.previo - f.actual) * (hayCobertura ? tasaMargen : 1)),
    );
    const baseImpacto = hayCobertura ? "MARGEN" : "INGRESOS";

    salida.push({
      clave: `VENTAS_EN_CAIDA:${f.sucursalId}`,
      tipo: "VENTAS_EN_CAIDA",
      severidad: severidadPorImpacto(impacto, caida >= 0.6),
      productoId: null,
      sucursalId: f.sucursalId,
      clienteId: null,
      causaRaiz:
        `${f.sucursal} facturó ${pesos(f.actual)} en los últimos ${cfg.ventanaTendenciaDias} días ` +
        `frente a ${pesos(f.previo)} en los ${cfg.ventanaTendenciaDias} anteriores: ` +
        `una caída del ${(caida * 100).toFixed(0)} %.`,
      accionSugerida:
        `Revisar la operación de ${f.sucursal}: disponibilidad, precios y actividad comercial ` +
        `del último mes.`,
      impactoEstimado: impacto,
      unidadesAfectadas: 0,
      evidencia: {
        ventanaDias: cfg.ventanaTendenciaDias,
        montoActual: dosDecimales(f.actual),
        montoPrevio: dosDecimales(f.previo),
        caidaPct: +(caida * 100).toFixed(1),
        // Qué se midió y con cuántos datos. Sin esto, quien lea la alerta no
        // puede distinguir un margen real de una estimación sobre facturación.
        baseImpacto,
        coberturaCostoPct: +(cobertura * 100).toFixed(1),
        ...(baseImpacto === "MARGEN"
          ? {
              tasaMargen: +tasaMargen.toFixed(4),
              formula: "(montoPrevio - montoActual) * tasaMargen",
            }
          : {
              motivo: SIN_COBERTURA,
              formula: "(montoPrevio - montoActual)  ← caída de facturación, NO de margen",
            }),
      },
    });
  }
  return recortar(salida, cfg.limitePorRegla);
}

// ── Margen bajo ──────────────────────────────────────────────────────────────

/**
 * Qué proporción de la facturación de la ventana trae costo.
 *
 * Se mide sobre el IMPORTE y no sobre el número de ventas: lo que distorsiona
 * un margen es el dinero que queda fuera del cálculo, no cuántas filas son.
 * Diez ventas grandes sin costo pesan más que mil pequeñas que sí lo tienen.
 */
export async function coberturaCosto(
  dias: number,
): Promise<{ total: number; conCosto: number; cobertura: number }> {
  const org = orgParaSql("coberturaCosto");
  const [f] = await prisma.$queryRaw<{ total: number; conCosto: number }[]>`
    SELECT COALESCE(SUM(v.total), 0)                                    AS total,
           COALESCE(SUM(v.total) FILTER (
             WHERE v."costoUnitario" IS NOT NULL), 0)                   AS "conCosto"
      FROM "Venta" v
     WHERE v."createdAt" >= NOW() - (${dias} || ' days')::interval
       AND v."organizationId" = ${org}
  `;
  const total = Number(f?.total ?? 0);
  const conCosto = Number(f?.conCosto ?? 0);
  // Sin ventas en la ventana no hay nada que distorsionar: cobertura plena.
  return { total, conCosto, cobertura: total > 0 ? conCosto / total : 1 };
}

interface FilaMargen {
  productoId: number;
  sku: string;
  producto: string;
  unidades: number;
  ingresos: number;
  costos: number;
  ventas: number;
}

/**
 * Margen bajo, calculado con el COSTO REAL de cada venta.
 *
 * Usa `Venta.costoUnitario`, el snapshot que introdujo el Bloque 1A. Antes esto
 * no se podía calcular con rigor: el único costo disponible era el actual del
 * catálogo, así que cambiar un costo reescribía el margen de meses cerrados.
 */
export async function generarAlertasMargen(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  // ── La puerta de cobertura ────────────────────────────────────────────────
  //
  // Filtrar `costoUnitario IS NOT NULL` deja el cálculo honesto POR FILA, pero
  // no por conjunto: si de cien ventas de un producto solo tres traen costo, la
  // consulta calcula el margen de esas tres y lo presenta como el del producto.
  // Una muestra disfrazada de total, y del tipo que nadie detecta mirando el
  // resultado, porque el número sale perfectamente plausible.
  //
  // Por eso la regla entera no se pronuncia si falta un solo peso de cobertura.
  const { cobertura } = await coberturaCosto(cfg.ventanaDemandaDias);
  if (cobertura < COBERTURA_COSTO_MINIMA) return [];

  const org = orgParaSql("generarAlertasMargen");

  const filas = await prisma.$queryRaw<FilaMargen[]>`
    SELECT v."productoId",
           p.sku,
           p.nombre                                             AS producto,
           SUM(v.cantidad)::int                                 AS unidades,
           SUM(v.total)                                         AS ingresos,
           SUM(v."costoUnitario" * v.cantidad)                  AS costos,
           COUNT(*)::int                                        AS ventas
    FROM "Venta" v
    JOIN "Producto" p ON p.id = v."productoId" AND p."organizationId" = ${org}
    WHERE v."createdAt" >= NOW() - (${cfg.ventanaDemandaDias} || ' days')::interval
      AND v."costoUnitario" IS NOT NULL
      AND v."organizationId" = ${org}
    GROUP BY v."productoId", p.sku, p.nombre
    HAVING SUM(v.total) > 0
       AND (SUM(v.total) - SUM(v."costoUnitario" * v.cantidad)) / SUM(v.total)
           < ${cfg.margenMinimo}
  `;

  const candidatas = filas.map((f): AlertaDetectada => {
      const margen = (f.ingresos - f.costos) / f.ingresos;
      // Lo que se deja de ganar frente al margen al que se aspira.
      const impacto = dosDecimales(
        Math.max(0, f.ingresos * (cfg.margenObjetivo - margen)),
      );
      return {
        clave: `MARGEN_BAJO:${f.productoId}`,
        tipo: "MARGEN_BAJO",
        severidad: severidadPorImpacto(impacto, margen <= 0),
        productoId: f.productoId,
        sucursalId: null,
        clienteId: null,
        causaRaiz:
          `${f.sku} vendió ${pesos(f.ingresos)} en ${cfg.ventanaDemandaDias} días con un margen ` +
          `bruto del ${(margen * 100).toFixed(1)} %, por debajo del ${(cfg.margenMinimo * 100).toFixed(0)} % ` +
          `mínimo. Al objetivo del ${(cfg.margenObjetivo * 100).toFixed(0)} % se dejan de ganar ` +
          `${pesos(impacto)}.`,
        accionSugerida:
          `Revisar el precio o el costo de ${f.sku}: subir precio, renegociar con el proveedor ` +
          `o retirarlo del surtido.`,
        impactoEstimado: impacto,
        unidadesAfectadas: f.unidades,
        evidencia: {
          ventanaDias: cfg.ventanaDemandaDias,
          ingresos: dosDecimales(f.ingresos),
          costos: dosDecimales(f.costos),
          margenPct: +(margen * 100).toFixed(2),
          margenMinimoPct: cfg.margenMinimo * 100,
          margenObjetivoPct: cfg.margenObjetivo * 100,
          ventas: f.ventas,
          // Se declara igual que en las otras dos reglas, aunque aquí solo pueda
          // valer MARGEN: llegar hasta este punto significa que la puerta de
          // cobertura se pasó. Quien lea una evidencia no debería tener que
          // saber qué regla la produjo para entender con qué se calculó.
          baseImpacto: "MARGEN",
          coberturaCostoPct: 100,
          formula: "ingresos * (margenObjetivo - margenReal)",
        },
      };
  });
  return recortar(candidatas, cfg.limitePorRegla);
}

// ── Cliente inactivo ─────────────────────────────────────────────────────────

interface FilaCliente {
  clienteId: number;
  sucursalPreferidaId: number | null;
  diasSinComprar: number;
  comprasHistoricas: number;
  /** Margen SOLO de las compras con costo. Nunca mezcla las que no lo traen. */
  margenHistorico: number;
  /** Facturación total del cliente, con y sin costo. */
  facturacionHistorica: number;
  /** Facturación de las compras que sí traen costo. Denominador de cobertura. */
  facturacionConCosto: number;
  diasDeHistoria: number;
}

/**
 * Clientes que dejaron de comprar.
 *
 * El impacto es el margen que ese cliente aportaba por día, proyectado sobre el
 * tiempo que lleva sin aparecer. No se imprime ni su nombre ni su contacto: la
 * alerta apunta al id y la interfaz decide qué mostrar según quién mire.
 */
export async function generarAlertasClientes(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  const org = orgParaSql("generarAlertasClientes");

  const filas = await prisma.$queryRaw<FilaCliente[]>`
    WITH actividad AS (
      SELECT v."clienteId",
             MAX(v."createdAt")                                        AS ultima,
             MIN(v."createdAt")                                        AS primera,
             COUNT(*)::int                                             AS compras,
             COALESCE(SUM(v.total - v."costoUnitario" * v.cantidad) FILTER (
               WHERE v."costoUnitario" IS NOT NULL), 0)                AS margen,
             COALESCE(SUM(v.total), 0)                                 AS facturacion,
             COALESCE(SUM(v.total) FILTER (
               WHERE v."costoUnitario" IS NOT NULL), 0)                AS "facturacionConCosto"
      FROM "Venta" v
      WHERE v."clienteId" IS NOT NULL
        AND v."organizationId" = ${org}
      GROUP BY v."clienteId"
    )
    SELECT c.id                                            AS "clienteId",
           c."sucursalPreferidaId",
           EXTRACT(DAY FROM (NOW() - a.ultima))::int       AS "diasSinComprar",
           a.compras                                       AS "comprasHistoricas",
           a.margen                                        AS "margenHistorico",
           a.facturacion                                   AS "facturacionHistorica",
           a."facturacionConCosto"                         AS "facturacionConCosto",
           GREATEST(EXTRACT(DAY FROM (a.ultima - a.primera))::int, 1) AS "diasDeHistoria"
    FROM "Cliente" c
    JOIN actividad a ON a."clienteId" = c.id
    WHERE a.ultima < NOW() - (${cfg.diasClienteInactivo} || ' days')::interval
      AND c."organizationId" = ${org}
  `;

  const candidatas = filas.map((f): AlertaDetectada => {
      // Cobertura POR CLIENTE: la del conjunto no sirve aquí, porque un cliente
      // concreto puede tener toda su historia sin costo aunque la base entera
      // esté casi completa.
      const cobertura =
        f.facturacionHistorica > 0
          ? f.facturacionConCosto / f.facturacionHistorica
          : 1;
      const hayCobertura = cobertura >= COBERTURA_COSTO_MINIMA;

      // Sin costo no hay margen, y aquí eso importaba doble: esta cifra viaja
      // literalmente al texto de las recomendaciones ("se pierden alrededor de
      // $X de margen al mes"). Con `COALESCE(costo, 0)` ese peso era el importe
      // facturado entero presentado como beneficio.
      const porDia =
        (hayCobertura ? f.margenHistorico : f.facturacionHistorica) / f.diasDeHistoria;
      const impacto = dosDecimales(Math.max(0, porDia * f.diasSinComprar));
      const baseImpacto = hayCobertura ? "MARGEN" : "INGRESOS";
      const queAporta = hayCobertura
        ? `${pesos(f.margenHistorico)} de margen`
        : `${pesos(f.facturacionHistorica)} facturados`;

      return {
        clave: `CLIENTE_INACTIVO:${f.clienteId}`,
        tipo: "CLIENTE_INACTIVO",
        severidad: severidadPorImpacto(impacto),
        productoId: null,
        sucursalId: f.sucursalPreferidaId,
        clienteId: f.clienteId,
        causaRaiz:
          `Un cliente con ${f.comprasHistoricas} compras y ${queAporta} ` +
          `histórico lleva ${f.diasSinComprar} días sin comprar, por encima de los ` +
          `${cfg.diasClienteInactivo} de referencia.`,
        accionSugerida:
          `Contactar al cliente desde su sede habitual y averiguar por qué dejó de comprar.`,
        impactoEstimado: impacto,
        unidadesAfectadas: 0,
        evidencia: {
          diasSinComprar: f.diasSinComprar,
          umbralDias: cfg.diasClienteInactivo,
          comprasHistoricas: f.comprasHistoricas,
          baseImpacto,
          coberturaCostoPct: +(cobertura * 100).toFixed(1),
          ...(hayCobertura
            ? {
                margenHistorico: dosDecimales(f.margenHistorico),
                margenPorDia: dosDecimales(porDia),
                formula: "margenPorDia * diasSinComprar",
              }
            : {
                motivo: SIN_COBERTURA,
                facturacionHistorica: dosDecimales(f.facturacionHistorica),
                ingresoPorDia: dosDecimales(porDia),
                formula: "ingresoPorDia * diasSinComprar  ← facturación, NO margen",
              }),
        },
      };
  });
  return recortar(candidatas, cfg.limitePorRegla);
}

// ── Reserva estancada y cuarentena prolongada ────────────────────────────────

interface FilaBloqueo {
  productoId: number;
  sucursalId: number;
  sku: string;
  sucursal: string;
  unidades: number;
  costo: number;
  diasQuieto: number;
}

/**
 * Consulta común a reserva y cuarentena.
 *
 * La antigüedad NO sale de `Inventario.updatedAt`: esa marca la toca cualquier
 * venta de la misma celda, así que una reserva de hace un mes parecería recién
 * hecha. Sale del ledger — el último asiento que tocó ese campo—, que es el
 * único sitio donde queda registrado cuándo se bloqueó cada unidad.
 */
async function bloqueosAntiguos(
  campo: "reservada" | "cuarentena",
  dias: number,
): Promise<FilaBloqueo[]> {
  const columna = campo === "reservada" ? Prisma.sql`i.reservada` : Prisma.sql`i.cuarentena`;
  const org = orgParaSql("bloqueosAntiguos");
  return prisma.$queryRaw<FilaBloqueo[]>`
    WITH ultimo AS (
      SELECT "productoId", "sucursalId", MAX("createdAt") AS cuando
      FROM "MovimientoInventario"
      WHERE "campoAfectado" = ${campo}
        AND "organizationId" = ${org}
      GROUP BY 1, 2
    )
    SELECT i."productoId",
           i."sucursalId",
           p.sku,
           s.nombre                                        AS sucursal,
           ${columna}                                      AS unidades,
           p.costo,
           EXTRACT(DAY FROM (NOW() - u.cuando))::int       AS "diasQuieto"
    FROM "Inventario" i
    JOIN "Producto" p ON p.id = i."productoId" AND p."organizationId" = ${org}
    JOIN "Sucursal" s ON s.id = i."sucursalId" AND s."organizationId" = ${org}
    JOIN ultimo u ON u."productoId" = i."productoId" AND u."sucursalId" = i."sucursalId"
    WHERE ${columna} > 0
      AND u.cuando < NOW() - (${dias} || ' days')::interval
      AND i."organizationId" = ${org}
  `;
}

/** Unidades comprometidas que llevan demasiado tiempo sin moverse. */
export async function generarAlertasReservas(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  const filas = await bloqueosAntiguos("reservada", cfg.diasReservaEstancada);
  const candidatas = filas.map((f): AlertaDetectada => {
      const impacto = dosDecimales(Math.max(0, f.unidades * f.costo));
      return {
        clave: `RESERVA_ESTANCADA:${f.productoId}:${f.sucursalId}`,
        tipo: "RESERVA_ESTANCADA",
        severidad: severidadPorImpacto(impacto),
        productoId: f.productoId,
        sucursalId: f.sucursalId,
        clienteId: null,
        causaRaiz:
          `${f.unidades} unidades de ${f.sku} llevan ${f.diasQuieto} días reservadas en ` +
          `${f.sucursal} sin que la operación avance. Son ${pesos(impacto)} comprometidos ` +
          `que no se pueden vender.`,
        accionSugerida:
          `Confirmar o liberar la reserva de ${f.unidades} unidades de ${f.sku} en ${f.sucursal}.`,
        impactoEstimado: impacto,
        unidadesAfectadas: f.unidades,
        evidencia: {
          unidadesReservadas: f.unidades,
          diasQuieto: f.diasQuieto,
          umbralDias: cfg.diasReservaEstancada,
          costoUnitario: f.costo,
          formula: "unidadesReservadas * costoUnitario",
        },
      };
  });
  return recortar(candidatas, cfg.limitePorRegla);
}

/** Mercancía bloqueada por revisión o daño que nadie ha resuelto. */
export async function generarAlertasCuarentena(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<AlertaDetectada[]> {
  const filas = await bloqueosAntiguos("cuarentena", cfg.diasCuarentenaProlongada);
  const candidatas = filas.map((f): AlertaDetectada => {
      const impacto = dosDecimales(Math.max(0, f.unidades * f.costo));
      return {
        clave: `CUARENTENA_PROLONGADA:${f.productoId}:${f.sucursalId}`,
        tipo: "CUARENTENA_PROLONGADA",
        severidad: severidadPorImpacto(impacto, f.diasQuieto > cfg.diasCuarentenaProlongada * 2),
        productoId: f.productoId,
        sucursalId: f.sucursalId,
        clienteId: null,
        causaRaiz:
          `${f.unidades} unidades de ${f.sku} llevan ${f.diasQuieto} días en cuarentena en ` +
          `${f.sucursal}. Cuanto más tiempo pasa, menos probable es recuperarlas: ` +
          `${pesos(impacto)} en riesgo.`,
        accionSugerida:
          `Resolver la cuarentena de ${f.unidades} unidades de ${f.sku} en ${f.sucursal}: ` +
          `liberar, devolver al proveedor o dar de baja como merma.`,
        impactoEstimado: impacto,
        unidadesAfectadas: f.unidades,
        evidencia: {
          unidadesEnCuarentena: f.unidades,
          diasQuieto: f.diasQuieto,
          umbralDias: cfg.diasCuarentenaProlongada,
          costoUnitario: f.costo,
          formula: "unidadesEnCuarentena * costoUnitario",
        },
      };
  });
  return recortar(candidatas, cfg.limitePorRegla);
}

// ── Orquestación ─────────────────────────────────────────────────────────────

/**
 * Los ocho tipos, agrupados por la funcion que los barre.
 *
 * Esta lista no es decorativa: es lo que autoriza a cerrar una alerta por
 * ausencia. Solo se puede afirmar que un problema desapareció si la regla que
 * lo detectaba se acaba de ejecutar; de otro modo, la ausencia solo significa
 * que nadie miró.
 */
const TIPOS_POR_REGLA = {
  stock: ["STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO"],
  ventas: ["VENTAS_EN_CAIDA"],
  margen: ["MARGEN_BAJO"],
  clientes: ["CLIENTE_INACTIVO"],
  reservas: ["RESERVA_ESTANCADA"],
  cuarentena: ["CUARENTENA_PROLONGADA"],
} as const satisfies Record<string, readonly TipoAlerta[]>;

/** Corre las ocho reglas, persiste el resultado y apaga lo que ya no aparece. */
export async function detectarTodas(
  cfg: UmbralesAlertas = UMBRALES,
): Promise<ResumenDeteccion> {
  const detectadas = [
    ...(await generarAlertasStock(cfg)),
    ...(await generarAlertasVentas(cfg)),
    ...(await generarAlertasMargen(cfg)),
    ...(await generarAlertasClientes(cfg)),
    ...(await generarAlertasReservas(cfg)),
    ...(await generarAlertasCuarentena(cfg)),
  ];
  // Se barrieron las seis reglas, luego los ocho tipos son cerrables.
  const evaluados = Object.values(TIPOS_POR_REGLA).flat() as TipoAlerta[];
  const resumen = await guardarAlertas(detectadas, evaluados);

  // Si la regla de margen no pudo pronunciarse, se dice. Un cero de alertas de
  // margen puede significar "todo va bien" o "no había con qué calcularlo", y
  // las dos cosas exigen decisiones opuestas: callarlo sería lo peor.
  const { cobertura } = await coberturaCosto(cfg.ventanaDemandaDias);
  if (cobertura < COBERTURA_COSTO_MINIMA) {
    resumen.omitidasPorCobertura = [
      {
        regla: "MARGEN_BAJO",
        motivo: SIN_COBERTURA,
        coberturaPct: +(cobertura * 100).toFixed(1),
      },
    ];
  }
  return resumen;
}

// ── Consulta y estado ────────────────────────────────────────────────────────

export interface FiltroAlertas {
  sucursalId?: number;
  tipo?: TipoAlerta;
  /**
   * Varios tipos a la vez. Mutuamente excluyente con `tipo`.
   *
   * Lo valida quien llama —la herramienta en `validar()` y el controlador en
   * `variosDe()`—, que rechazan con 400 una lista vacía, con más de tres
   * valores, con duplicados o con un tipo que no esté en `TIPOS_ALERTA`. Aquí
   * llega ya acotada: este servicio no es la frontera.
   */
  tipos?: TipoAlerta[];
  estado?: EstadoAlerta;
  soloAbiertas?: boolean;
  limite?: number;
}

/**
 * El `where` que comparten la página y su conteo.
 *
 * ── Por qué se extrae en vez de escribirlo dos veces ────────────────────────
 *
 * Porque un conteo que no filtre exactamente igual que las filas es peor que no
 * tener conteo: da un número que nadie puede comprobar y que parece
 * autoritativo. Con dos copias, la primera vez que alguien añada un filtro a
 * una y no a la otra, el total empieza a mentir en silencio. Una sola
 * definición hace que esa divergencia no sea posible.
 *
 * `soloAbiertas` pisa `estado` cuando vienen los dos, porque se expande
 * después. Es el comportamiento que ya había y se conserva TAL CUAL: este
 * cambio arregla el conteo, no la semántica de los filtros.
 *
 * El inquilino no está aquí, y no es un olvido: `Alerta` figura en
 * `MODELOS_CON_TENANT` y tanto `findMany` como `count` en `CON_WHERE`, así que
 * la extensión de Prisma añade `organizationId` —y lo pisa si alguien lo
 * trajera— a las dos consultas por igual.
 */
function whereAlertas(filtro: FiltroAlertas): Prisma.AlertaWhereInput {
  return {
    ...(filtro.sucursalId !== undefined ? { sucursalId: filtro.sucursalId } : {}),
    // `tipo` y `tipos` nunca llegan los dos: quien llama rechaza esa
    // combinación con 400 antes de llegar aquí. Si alguna vez llegaran, el
    // segundo pisaría al primero por el orden de expansión —y por eso la
    // exclusión se comprueba arriba y no se resuelve aquí en silencio—.
    ...(filtro.tipo ? { tipo: filtro.tipo } : {}),
    ...(filtro.tipos && filtro.tipos.length > 0 ? { tipo: { in: filtro.tipos } } : {}),
    ...(filtro.estado ? { estado: filtro.estado } : {}),
    ...(filtro.soloAbiertas ? { estado: { in: ABIERTOS } } : {}),
  };
}

/** La página: orden por impacto y tope. El `where` llega ya construido. */
function paginaAlertas(filtro: FiltroAlertas, where: Prisma.AlertaWhereInput) {
  return prisma.alerta.findMany({
    where,
    orderBy: [{ impactoEstimado: "desc" }, { fechaDeteccion: "desc" }],
    take: Math.min(200, Math.max(1, filtro.limite ?? 50)),
  });
}

/** Alertas ordenadas por lo que más cuesta, que es como hay que mirarlas. */
export async function listarAlertas(filtro: FiltroAlertas = {}) {
  return paginaAlertas(filtro, whereAlertas(filtro));
}

/**
 * La página Y el total REAL del conjunto que la contiene.
 *
 * ── Por qué existe aparte de `listarAlertas` ────────────────────────────────
 *
 * Para no cambiarle la firma a `listarAlertas`, que varios llamadores usan
 * directamente como array, y para no cobrarles un `count` que no piden.
 *
 * ── Por qué `Promise.all` y no `$transaction` ───────────────────────────────
 *
 * Es el patrón que ya usan `clientes.service.ts` e `inventory.service.ts` para
 * exactamente esto, y no hay ni un `$transaction([...])` en el repositorio. Una
 * escritura entre las dos consultas puede desfasar el conteo en una fila; para
 * un contador informativo eso es aceptable, y envolverlo introduciría un patrón
 * nuevo para ganar una exactitud que nadie necesita.
 */
export async function listarAlertasConTotal(filtro: FiltroAlertas = {}) {
  const where = whereAlertas(filtro);
  const [alertas, totalCount, porTipo] = await Promise.all([
    paginaAlertas(filtro, where),
    // MISMO `where`, SIN `take`. Es la única forma de saber cuántas hay: la
    // página no lo dice ni puede decirlo, porque está cortada justo donde el
    // dato se vuelve interesante.
    prisma.alerta.count({ where }),
    // ── Por qué el reparto por tipo, y por qué aquí ─────────────────────────
    //
    // Porque `totalCount` dice CUÁNTAS y no DE QUÉ, y la página no sirve para
    // deducirlo: va ordenada por impacto económico, y un sobrestock inmoviliza
    // cientos de miles mientras un agotado no tiene capital parado. Con 66
    // alertas abiertas en una sede, las 20 primeras fueron 19 sobrestocks y un
    // cliente inactivo; las 26 de agotado y las 14 de crítico no aparecían por
    // ningún lado. Quien preguntaba qué falta recibía un informe de lo que
    // sobra, sin una sola pista de que existiera otra cosa.
    //
    // MISMO `where` que la página y que el conteo, por construcción: los tres
    // lo reciben de `whereAlertas`. Un reparto que filtrara distinto daría
    // porcentajes que no suman y que nadie podría comprobar.
    //
    // `_count` y `_sum` en la MISMA agregación: el importe no cuesta una
    // consulta más, y sin él se sabe que hay 22 sobrestocks pero no que pesan
    // diez veces más que los quiebres. "Capital inmovilizado" es una magnitud,
    // no un recuento.
    //
    // `groupBy` está en `CON_WHERE`, así que la extensión de Prisma le inyecta
    // `organizationId` igual que a las otras dos consultas. Importa: un
    // agregado que atravesara el inquilino sería una fuga aunque no devolviera
    // ni una fila, porque diría cuántas hay al otro lado.
    prisma.alerta.groupBy({
      by: ["tipo"],
      where,
      _count: { _all: true },
      _sum: { impactoEstimado: true },
    }),
  ]);
  return { alertas, totalCount, porTipo };
}

/**
 * Transiciones que puede hacer una PERSONA.
 *
 * Una alerta cerrada solo vuelve a NUEVA, y normalmente eso lo hace el detector
 * cuando el problema reaparece. Reabrirla a mano directamente a EN_PROCESO
 * saltaría ese paso y dejaría una alerta "en curso" sin que nadie sepa por qué
 * volvió.
 *
 * NO_APLICA no aparece como destino de ninguna transición, y es a propósito:
 * solo lo escribe el cierre automático. Significa "el problema dejó de existir
 * sin que nadie hiciera nada", y eso es una observación del sistema, no una
 * opinión. Cuando una persona quiere decir "esto no me interesa", el estado que
 * busca es DESCARTADA. Mezclarlos haría imposible medir después cuántas alertas
 * se apagaron solas.
 *
 * Desde NO_APLICA sí se sale a mano: alguien puede saber que en realidad sí
 * hubo una intervención (RESUELTA) o que la alerta nunca debió emitirse
 * (DESCARTADA).
 */
const TRANSICIONES: Record<EstadoAlerta, EstadoAlerta[]> = {
  NUEVA: ["EN_PROCESO", "RESUELTA", "DESCARTADA"],
  EN_PROCESO: ["RESUELTA", "DESCARTADA", "NUEVA"],
  RESUELTA: ["NUEVA"],
  DESCARTADA: ["NUEVA"],
  NO_APLICA: ["NUEVA", "RESUELTA", "DESCARTADA"],
};

export async function actualizarEstadoAlerta(
  id: number,
  nuevo: EstadoAlerta,
  notas?: string,
) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, "Id de alerta inválido");
  }
  const alerta = await prisma.alerta.findUnique({ where: { id } });
  if (!alerta) throw new AppError(404, `Alerta ${id} no encontrada`);

  if (alerta.estado === nuevo) return alerta;
  if (!TRANSICIONES[alerta.estado].includes(nuevo)) {
    throw new AppError(
      409,
      `No se puede pasar de ${alerta.estado} a ${nuevo}.`,
    );
  }

  return prisma.alerta.update({
    where: { id },
    data: {
      estado: nuevo,
      resueltaEn: nuevo === "RESUELTA" ? new Date() : null,
      ...(notas !== undefined ? { notas } : {}),
    },
  });
}
