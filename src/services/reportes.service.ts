import { Prisma } from "@prisma/client";
import { prisma } from "../utils/prisma";
import { orgParaSql } from "../tenancy/contexto";

const TOP = 10;
type Agrupacion = "dia" | "semana" | "mes";

// --- Reporte de inventario: rotación + stock valorizado por sucursal ---
export const reporteInventario = async () => {
  const ventasPorProd = await prisma.venta.groupBy({
    by: ["productoId", "sku", "nombre"],
    _sum: { cantidad: true, total: true },
    orderBy: { _sum: { cantidad: "desc" } },
    take: TOP,
  });

  const ids = ventasPorProd.map((v) => v.productoId);
  const stockPorProd = ids.length
    ? await prisma.inventario.groupBy({
        by: ["productoId"],
        where: { productoId: { in: ids } },
        _sum: { cantidad: true },
      })
    : [];
  const stockMap = new Map(
    stockPorProd.map((s) => [s.productoId, s._sum.cantidad ?? 0]),
  );

  const rotacion = ventasPorProd.map((v) => {
    const vendidas = v._sum.cantidad ?? 0;
    const stock = stockMap.get(v.productoId) ?? 0;
    return {
      sku: v.sku,
      nombre: v.nombre,
      vendidas,
      stockActual: stock,
      montoVendido: +(v._sum.total ?? 0).toFixed(2),
      rotacion: stock > 0 ? +(vendidas / stock).toFixed(2) : null,
    };
  });

  // Stock valorizado por sucursal (cantidad * precio de referencia).
  //
  // ── Por qué esta agregación se ejecuta en PostgreSQL ───────────────────────
  //
  // La salida son 15 filas: una por sucursal, con dos números. La versión
  // anterior las obtenía trayéndose a Node las 225.000 filas de `Inventario`
  // con dos relaciones anidadas, y sumando en un bucle de JavaScript.
  //
  // El `select` anidado de Prisma NO se traduce a un JOIN: emite consultas
  // separadas y cose los resultados en memoria. En la práctica eran tres
  // consultas —las 225.000 filas de inventario, las 15 sucursales, y una
  // sentencia de 94 KB con 15.001 marcadores para traer los precios— más el
  // coste de materializar 225.000 objetos con sus relaciones.
  //
  // Medido contra la demo: PostgreSQL resolvía su parte en ~356 ms mientras el
  // endpoint tardaba 17–20 s, con un pico de +590 MB por petición. El trabajo
  // estaba en Node, no en la base. Este GROUP BY hace lo mismo en ~227 ms y
  // devuelve 15 filas.
  //
  // Se agrupa por NOMBRE de sucursal, igual que antes, para no cambiar la forma
  // de la respuesta. El desempate por nombre sí es nuevo: cuando dos sedes
  // empataban en valor, el orden anterior dependía del de inserción en el Map.
  const org = orgParaSql("reporteInventario");
  const valorizado = await prisma.$queryRaw<
    { sucursal: string; valor: number | null; unidades: bigint | null }[]
  >`
    SELECT s.nombre                   AS sucursal,
           SUM(i.cantidad * p.precio) AS valor,
           SUM(i.cantidad)::bigint    AS unidades
    FROM "Inventario" i
    JOIN "Sucursal" s ON s.id = i."sucursalId" AND s."organizationId" = ${org}
    JOIN "Producto" p ON p.id = i."productoId" AND p."organizationId" = ${org}
    WHERE i."organizationId" = ${org}
    GROUP BY s.nombre
    ORDER BY SUM(i.cantidad * p.precio) DESC, s.nombre ASC
  `;

  // El redondeo se mantiene en JavaScript y con la misma expresión de antes,
  // para no alterar el valor que ya devolvía el endpoint. `unidades` llega como
  // BIGINT —SUM sobre una columna entera— y se convierte explícitamente: el
  // total ronda los 179 millones, muy dentro del rango exacto de Number.
  const stockValorizado = valorizado.map((r) => ({
    sucursal: r.sucursal,
    valor: +(r.valor ?? 0).toFixed(2),
    unidades: Number(r.unidades ?? 0),
  }));

  return { rotacion, stockValorizado };
};

// --- Reporte de clientes: top por monto/compras + ventas por tipo ---
export const reporteClientes = async () => {
  const porCliente = await prisma.venta.groupBy({
    by: ["clienteId"],
    where: { clienteId: { not: null } },
    _sum: { total: true },
    _count: { _all: true },
    orderBy: { _sum: { total: "desc" } },
    take: TOP,
  });

  const ids = porCliente.map((c) => c.clienteId!).filter((x) => x != null);
  const clientes = ids.length
    ? await prisma.cliente.findMany({ where: { id: { in: ids } } })
    : [];
  const cmap = new Map(clientes.map((c) => [c.id, c]));

  const topClientes = porCliente.map((c) => ({
    nombre: cmap.get(c.clienteId!)?.nombre ?? "(desconocido)",
    tipo: cmap.get(c.clienteId!)?.tipo ?? null,
    compras: c._count._all,
    monto: +(c._sum.total ?? 0).toFixed(2),
  }));

  const tipos: Array<"MAYORISTA" | "MINORISTA" | "OTRO"> = [
    "MAYORISTA",
    "MINORISTA",
    "OTRO",
  ];
  const porTipo = [];
  for (const t of tipos) {
    const agg = await prisma.venta.aggregate({
      where: { cliente: { tipo: t } },
      _sum: { total: true },
      _count: { _all: true },
    });
    porTipo.push({
      tipo: t,
      compras: agg._count._all,
      monto: +(agg._sum.total ?? 0).toFixed(2),
    });
  }

  return { topClientes, porTipo };
};

/**
 * Etiqueta de período, en SQL, equivalente a la que producía el bucle de
 * JavaScript.
 *
 * La equivalencia se comprobó contra la demo: día 181 = 181, semana 27 = 27,
 * mes 7 = 7. `Venta.createdAt` es `timestamp without time zone` y guarda UTC
 * —Prisma escribe siempre en UTC—, así que `date_trunc` y `to_char` operan
 * sobre los mismos instantes que veía `toISOString()`. No hay conversión de
 * zona por medio y por eso no hay desplazamiento de un día en los bordes.
 *
 * `IYYY`/`IW` son año y semana ISO, que es justo lo que calculaba a mano el
 * código anterior (jueves de la semana como referencia).
 *
 * Devuelve un fragmento de SQL FIJO, elegido con un `switch` sobre un tipo
 * cerrado: no entra aquí ningún texto del usuario. El controlador ya restringe
 * `agrupacion` a los tres valores admitidos.
 */
const expresionPeriodo = (agrupacion: Agrupacion): Prisma.Sql => {
  switch (agrupacion) {
    case "mes":
      return Prisma.sql`to_char("createdAt", 'YYYY-MM')`;
    case "semana":
      return Prisma.sql`to_char("createdAt", 'IYYY-"S"IW')`;
    default:
      return Prisma.sql`to_char("createdAt", 'YYYY-MM-DD')`;
  }
};

/**
 * Ventana por defecto cuando la petición no acota fechas, en días.
 *
 * Se cuenta hacia atrás desde hoy: `desde = hoy - 90`, `hasta = hoy`, ambos
 * extremos incluidos. El rango efectivo se devuelve en la respuesta, así que la
 * interfaz muestra el período real y no tiene que deducirlo.
 */
export const RANGO_POR_DEFECTO_DIAS = 90;

// --- Reporte ejecutivo: totales, serie por período y sucursales top ---
export const reporteEjecutivo = async (
  desde?: string,
  hasta?: string,
  agrupacion: Agrupacion = "dia",
) => {
  // Rango por defecto: los últimos 90 días.
  //
  // Antes, sin `desde` ni `hasta`, el filtro quedaba vacío y el informe leía el
  // histórico completo. Eso hacía que el coste creciera con el negocio mientras
  // la respuesta seguía pesando lo mismo, y era justo lo que pedía el dashboard
  // al abrir la pestaña, porque sus campos de fecha empiezan vacíos.
  //
  // El rango aplicado se devuelve en `rango`, así que la interfaz puede decir
  // qué período está mostrando en vez de dar a entender que son todos los datos.
  let desdeEfectivo = desde;
  let hastaEfectivo = hasta;
  if (!desde && !hasta) {
    const inicio = new Date();
    inicio.setUTCDate(inicio.getUTCDate() - RANGO_POR_DEFECTO_DIAS);
    desdeEfectivo = inicio.toISOString().slice(0, 10);
    hastaEfectivo = new Date().toISOString().slice(0, 10);
  }

  const gte = desdeEfectivo ? new Date(desdeEfectivo) : undefined;
  const lte = hastaEfectivo
    ? new Date(hastaEfectivo + "T23:59:59.999Z")
    : undefined;
  const rango =
    gte || lte
      ? { createdAt: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } }
      : {};

  // El mismo filtro, en SQL, para la consulta de la serie. Se construye con
  // `Prisma.sql`, que parametriza: las fechas viajan como parámetros, nunca
  // interpoladas en el texto de la consulta.
  // El filtro de organización se antepone y el resto del rango se encadena con
  // AND. Escrito así, el `WHERE` deja de ser opcional: antes había una rama sin
  // cláusula (`Prisma.empty`) y era justo el caso en que la consulta habría
  // barrido las ventas de todos los clientes.
  const orgSql = orgParaSql("resumenVentas");
  const filtroSql = Prisma.sql`WHERE "organizationId" = ${orgSql}${
    gte && lte
      ? Prisma.sql` AND "createdAt" >= ${gte} AND "createdAt" <= ${lte}`
      : gte
        ? Prisma.sql` AND "createdAt" >= ${gte}`
        : lte
          ? Prisma.sql` AND "createdAt" <= ${lte}`
          : Prisma.empty
  }`;

  const totales = await prisma.venta.aggregate({
    where: rango,
    _sum: { cantidad: true, total: true },
    _count: { _all: true },
  });

  const porSucRaw = await prisma.venta.groupBy({
    by: ["sucursalId"],
    where: rango,
    _sum: { total: true, cantidad: true },
    _count: { _all: true },
    orderBy: { _sum: { total: "desc" } },
    take: 5,
  });
  const sucIds = porSucRaw.map((s) => s.sucursalId);
  const sucs = sucIds.length
    ? await prisma.sucursal.findMany({ where: { id: { in: sucIds } } })
    : [];
  const sMap = new Map(sucs.map((s) => [s.id, s.nombre]));
  const porSucursal = porSucRaw.map((s) => ({
    sucursal: sMap.get(s.sucursalId) ?? String(s.sucursalId),
    ventas: s._count._all,
    unidades: s._sum.cantidad ?? 0,
    monto: +(s._sum.total ?? 0).toFixed(2),
  }));

  // ── Serie temporal: se agrega en PostgreSQL ────────────────────────────────
  //
  // Antes esto era un `findMany` sin límite y un bucle sobre un `Map`: se
  // traían a Node TODAS las ventas del rango —180.620 sin filtro— para producir
  // como mucho 181 períodos. PostgreSQL resolvía su parte en ~259 ms mientras
  // el endpoint tardaba 4,7–6,2 s, con un pico de +224 MB por petición. El
  // trabajo estaba en materializar las filas, no en calcular.
  //
  // El `GROUP BY` devuelve ya ordenado y con el mismo número de períodos que
  // producía el bucle: comprobado día 181, semana 27, mes 7.
  const serieRaw = await prisma.$queryRaw<
    { periodo: string; ventas: bigint; monto: number | null }[]
  >`
    SELECT ${expresionPeriodo(agrupacion)} AS periodo,
           COUNT(*)::bigint               AS ventas,
           SUM(total)                     AS monto
    FROM "Venta"
    ${filtroSql}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  // El redondeo se mantiene en JavaScript y con la misma expresión de antes,
  // para no alterar los montos que ya devolvía el endpoint. `ventas` llega como
  // BIGINT —COUNT(*)— y se convierte explícitamente.
  const serie = serieRaw.map((r) => ({
    periodo: r.periodo,
    ventas: Number(r.ventas),
    monto: +(r.monto ?? 0).toFixed(2),
  }));

  return {
    // Se devuelve el rango EFECTIVAMENTE aplicado, no el que llegó en la
    // petición: sin `desde` ni `hasta` son los últimos 90 días, y la interfaz
    // necesita poder decirlo en vez de dar a entender que muestra todo.
    // `porDefecto` distingue "el usuario pidió estas fechas" de "las pusimos
    // nosotros", sin que haga falta comparar cadenas en el cliente.
    rango: {
      desde: desdeEfectivo ?? null,
      hasta: hastaEfectivo ?? null,
      agrupacion,
      porDefecto: !desde && !hasta,
      dias: !desde && !hasta ? RANGO_POR_DEFECTO_DIAS : null,
    },
    totales: {
      ventas: totales._count._all,
      unidades: totales._sum.cantidad ?? 0,
      monto: +(totales._sum.total ?? 0).toFixed(2),
    },
    porSucursal,
    serie,
  };
};
