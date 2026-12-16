import type { PrismaClient } from "@prisma/client";

/**
 * Invariantes del libro mayor de inventario, en SQL agregado.
 *
 * ══════════════════════════════════════════════════════════════════════════
 *  `cantidadAntes` y `cantidadDespues` son fotos de saldo construidas en
 *  ORDEN DE INSERCIÓN. Para validar continuidad hay que ordenar por `id`;
 *  NO ordenar solo por `createdAt`, porque la fecha de negocio puede ser
 *  retroactiva.
 * ══════════════════════════════════════════════════════════════════════════
 *
 * ── De dónde sale esa advertencia ────────────────────────────────────────────
 *
 * De un falso positivo que costó un bloque entero de diagnóstico. Una
 * comprobación escrita durante IA-2 comparaba `Inventario.cantidad` con el
 * `cantidadDespues` del "último movimiento", tomando como último el más
 * reciente por `createdAt`. Dio 15.974 celdas descuadradas en ensayo y 15.622
 * en demo, y ninguna lo estaba.
 *
 * El seed escribe las ventas en el orden en que las genera, arrastrando el
 * saldo correctamente, pero les pone fechas de negocio repartidas al azar
 * dentro de una ventana de 180 días. Así que el asiento con la fecha más
 * reciente NO es el último que se escribió, y su foto de saldo corresponde a
 * otro punto de la historia. Ordenando por `id`: cero descuadres, cero
 * eslabones rotos, en las 225.000 celdas de las dos bases.
 *
 * Por eso aquí no hay ninguna función que ordene por fecha para obtener un
 * saldo. La única que mira `createdAt` es `continuidadRotaPorFecha`, y existe
 * justamente para demostrar que ese criterio NO es una invariante.
 *
 * ── Por qué SQL crudo y no el cliente de Prisma ──────────────────────────────
 *
 * Por dos motivos. El primero es el volumen: son 225.000 celdas y ~396.000
 * asientos, y traerlos a Node para sumarlos sería tan lento como innecesario
 * cuando Postgres agrega en tres segundos.
 *
 * El segundo es la compatibilidad. La base de demo es anterior al Bloque 1A y
 * no tiene la columna `campoAfectado`; el cliente generado de Prisma sí la
 * conoce, así que cualquier consulta tipada contra demo fallaría. En SQL crudo
 * las mismas funciones sirven para las dos bases: se detecta la columna y se
 * ajusta el filtro.
 */

/** Los cuatro campos de `Inventario` que un asiento puede mover. */
export const CAMPOS_STOCK = [
  "cantidad",
  "reservada",
  "enTransito",
  "cuarentena",
] as const;

export type CampoStock = (typeof CAMPOS_STOCK)[number];

/**
 * Comprueba que el nombre de campo es uno de los cuatro conocidos.
 *
 * Los nombres se interpolan en el SQL —no se pueden parametrizar identificadores
 * de columna—, así que la lista blanca es lo único que separa esto de una
 * inyección. Es una función y no una comprobación suelta para que ningún camino
 * pueda saltársela.
 */
function columna(campo: CampoStock): string {
  if (!CAMPOS_STOCK.includes(campo)) {
    throw new Error(`Campo de stock desconocido: ${String(campo)}`);
  }
  return `"${campo}"`;
}

const unConteo = async (db: PrismaClient, sql: string): Promise<number> => {
  const filas = await db.$queryRawUnsafe<{ n: number }[]>(sql);
  return Number(filas[0]?.n ?? 0);
};

/**
 * ¿Existe la columna `campoAfectado`?
 *
 * En ensayo sí (Bloque 1A en adelante) y hay que filtrar por ella. En demo no,
 * y todos sus asientos son físicos, así que la ausencia del filtro es correcta.
 */
export async function tieneCampoAfectado(db: PrismaClient): Promise<boolean> {
  const filas = await db.$queryRawUnsafe<{ n: number }[]>(
    `select count(*)::int as n from information_schema.columns
      where table_schema = 'public'
        and table_name  = 'MovimientoInventario'
        and column_name = 'campoAfectado'`,
  );
  return Number(filas[0]?.n ?? 0) > 0;
}

/**
 * Cuáles de los cuatro campos existen realmente en esta base.
 *
 * La demo es anterior al Bloque 1A: su tabla `Inventario` solo tiene
 * `cantidad`. Preguntar allí por `reservada` no devuelve cero, revienta con
 * "column does not exist" —lo encontró la primera ejecución de estas pruebas
 * contra la demo—. Así que primero se mira qué hay y solo se comprueba eso.
 */
export async function camposPresentes(db: PrismaClient): Promise<CampoStock[]> {
  const filas = await db.$queryRawUnsafe<{ column_name: string }[]>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'Inventario'`,
  );
  const hay = new Set(filas.map((f) => f.column_name));
  return CAMPOS_STOCK.filter((c) => hay.has(c));
}

/** Filtro por campo, o cadena vacía si el esquema no distingue campos. */
function filtroCampo(campo: CampoStock, conCampoAfectado: boolean): string {
  if (!conCampoAfectado) {
    // Sin la columna, el esquema solo sabe de stock físico. Pedirle los
    // asientos de `reservada` no es un error: la respuesta correcta es "no hay".
    return campo === "cantidad" ? "" : ` and false`;
  }
  return ` and m."campoAfectado" = '${campo}'`;
}

/**
 * Celdas donde `SUM(delta)` del campo no coincide con el valor guardado.
 *
 * Esta es LA invariante. El saldo base es cero: el seed abre cada celda con un
 * asiento cuyo `cantidadAntes` es 0, así que no hay saldo inicial implícito que
 * añadir a la suma.
 *
 * Incluye las celdas sin ningún asiento del campo: para ellas la suma es 0 y el
 * valor guardado tiene que ser 0 también. Dejarlas fuera escondería justo el
 * caso de "alguien escribió inventario sin pasar por el ledger".
 */
export async function descuadresPorCampo(
  db: PrismaClient,
  campo: CampoStock,
  conCampoAfectado: boolean,
): Promise<number> {
  const col = columna(campo);
  return unConteo(
    db,
    `select count(*)::int as n
       from "Inventario" i
      where i.${col} <> coalesce((
              select sum(m.delta) from "MovimientoInventario" m
               where m."productoId" = i."productoId"
                 and m."sucursalId" = i."sucursalId"
                     ${filtroCampo(campo, conCampoAfectado)}), 0)`,
  );
}

/**
 * Asientos cuya aritmética interna no cierra.
 *
 * No depende de ningún orden: cada fila se verifica contra sí misma.
 */
export async function erroresAritmetica(db: PrismaClient): Promise<number> {
  return unConteo(
    db,
    `select count(*)::int as n from "MovimientoInventario"
      where "cantidadAntes" + delta <> "cantidadDespues"`,
  );
}

/**
 * Eslabones rotos de la cadena de fotos, en ORDEN DE INSERCIÓN.
 *
 * Para cada serie de asientos de la misma celda —y del mismo campo, donde el
 * esquema los distingue—, el `cantidadAntes` de uno debe ser el
 * `cantidadDespues` del anterior.
 *
 * `ORDER BY id` y nada más: es el orden en el que se escribieron las fotos, y
 * por tanto el único en el que encajan. Ver la advertencia de la cabecera.
 */
export async function continuidadRota(
  db: PrismaClient,
  conCampoAfectado: boolean,
): Promise<number> {
  const particion = conCampoAfectado
    ? `m."productoId", m."sucursalId", m."campoAfectado"`
    : `m."productoId", m."sucursalId"`;
  return unConteo(
    db,
    `select count(*)::int as n from (
       select m."cantidadAntes" as ca,
              lag(m."cantidadDespues") over (
                partition by ${particion} order by m.id) as prev
         from "MovimientoInventario" m) q
      where prev is not null and prev <> ca`,
  );
}

/**
 * Lo mismo, pero ordenando por fecha de negocio.
 *
 * ⚠️ NO es una invariante y no debe usarse para validar nada. Está aquí para
 * una prueba de contrato: en un dataset legítimo con fechas retroactivas este
 * número puede ser mayor que cero mientras `continuidadRota` vale cero. Es la
 * demostración de que la fecha no sirve para reconstruir la foto de saldo.
 */
export async function continuidadRotaPorFecha(
  db: PrismaClient,
  conCampoAfectado: boolean,
): Promise<number> {
  const particion = conCampoAfectado
    ? `m."productoId", m."sucursalId", m."campoAfectado"`
    : `m."productoId", m."sucursalId"`;
  return unConteo(
    db,
    `select count(*)::int as n from (
       select m."cantidadAntes" as ca,
              lag(m."cantidadDespues") over (
                partition by ${particion} order by m."createdAt", m.id) as prev
         from "MovimientoInventario" m) q
      where prev is not null and prev <> ca`,
  );
}

/** Volumen inspeccionado, para que el informe diga sobre qué se pronunció. */
export async function volumen(
  db: PrismaClient,
): Promise<{ celdas: number; movimientos: number }> {
  const [celdas, movimientos] = await Promise.all([
    unConteo(db, `select count(*)::int as n from "Inventario"`),
    unConteo(db, `select count(*)::int as n from "MovimientoInventario"`),
  ]);
  return { celdas, movimientos };
}

/** Recuento completo. Devuelve conteos agregados, jamás filas de negocio. */
export async function revisarLedger(db: PrismaClient) {
  const conCampoAfectado = await tieneCampoAfectado(db);
  const campos = await camposPresentes(db);
  const { celdas, movimientos } = await volumen(db);

  // Solo los campos que esta base tiene. En la demo es únicamente `cantidad`.
  const descuadres: Partial<Record<CampoStock, number>> = {};
  for (const campo of campos) {
    descuadres[campo] = await descuadresPorCampo(db, campo, conCampoAfectado);
  }

  return {
    conCampoAfectado,
    campos,
    celdas,
    movimientos,
    descuadres,
    aritmetica: await erroresAritmetica(db),
    continuidadPorId: await continuidadRota(db, conCampoAfectado),
    continuidadPorFecha: await continuidadRotaPorFecha(db, conCampoAfectado),
  };
}
