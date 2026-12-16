import {
  Prisma,
  OrigenVenta,
  TipoMovimiento,
  OrigenMovimiento,
} from "@prisma/client";
import { prisma, TX_OPTS } from "../utils/prisma";
import { AppError } from "../utils/errors";

// ── 1. BUSCAR PRODUCTOS ────────────────────────────────────────────────────────
export interface SearchParams {
  buscar: string;
  sucursal?: number;
  pagina: number;
  limite: number;
  /**
   * Modo conteo: devuelve el total del catalogo sin filtrar por termino.
   *
   * Antes se conseguia lo mismo mandando un termino vacio, y ahi estaba el
   * problema: "quiero contar" y "olvide el termino" producian la misma
   * consulta. Ahora se piden cosas distintas de forma distinta.
   */
  contar?: boolean;
}

/** Ventana de la rotación que consume el dashboard, en días. */
export const VENTANA_ROTACION_DIAS = 30;

export interface VentaPorSucursal {
  sucursalId: number;
  cantidad: number;
}

/**
 * Ventas de los últimos `VENTANA_ROTACION_DIAS` agrupadas por (producto,
 * sucursal), indexadas por `productoId`.
 *
 * Se consulta solo los productos de la página en curso: `/api/buscar` devuelve
 * 50 filas como mucho, así que agrupar el histórico completo sería trabajo
 * tirado. El `where` aprovecha el índice de `Venta.createdAt`.
 *
 * ⚠️ `sucursalId` sale como NÚMERO, no como texto. El dashboard lo cruza contra
 * `stocks[].sucursalId` con `===`, y `"1" === 1` es false: emitirlo como string
 * dejaría la rotación en cero para todo y marcaría el catálogo entero como
 * "candidato a remate".
 */
const ventasPorSucursalDe = async (
  productoIds: number[],
): Promise<Map<number, VentaPorSucursal[]>> => {
  const indice = new Map<number, VentaPorSucursal[]>();
  if (productoIds.length === 0) return indice;

  const desde = new Date(
    Date.now() - VENTANA_ROTACION_DIAS * 24 * 60 * 60 * 1000,
  );

  const filas = await prisma.venta.groupBy({
    by: ["productoId", "sucursalId"],
    _sum: { cantidad: true },
    where: { productoId: { in: productoIds }, createdAt: { gte: desde } },
  });

  for (const f of filas) {
    const lista = indice.get(f.productoId) ?? [];
    lista.push({ sucursalId: f.sucursalId, cantidad: f._sum.cantidad ?? 0 });
    indice.set(f.productoId, lista);
  }

  return indice;
};

export const searchProducts = async ({
  buscar,
  sucursal,
  pagina,
  limite,
  contar = false,
}: SearchParams) => {
  const skip = (pagina - 1) * limite;

  // ── El filtro, que antes solo miraba el nombre ────────────────────────────
  //
  // La herramienta del agente se anuncia como "Nombre, SKU o parte del nombre"
  // y el servicio filtraba unicamente por `nombre`: buscar por SKU no devolvia
  // nada aunque el SKU existiera. Ahora el OR cubre las tres cosas que el
  // contrato promete.
  //
  // `descripcion` entra tambien porque es donde vive el texto util de muchos
  // productos, y es un campo de catalogo: no hay nada personal ni de otra
  // organizacion en el. El resto de columnas quedan fuera a proposito -- una
  // busqueda libre sobre todo es una forma de leer lo que no se pidio.
  const where: Prisma.ProductoWhereInput = contar
    ? {}
    : {
        OR: [
          { sku: { contains: buscar, mode: "insensitive" } },
          { nombre: { contains: buscar, mode: "insensitive" } },
          { descripcion: { contains: buscar, mode: "insensitive" } },
        ],
      };

  if (sucursal) {
    where.stocks = { some: { sucursalId: sucursal, cantidad: { gt: 0 } } };
  }

  if (contar) {
    // Solo el numero. Ni una fila, ni las ventas por sucursal: quien cuenta el
    // catalogo no necesita verlo, y traerlo seria devolverlo por la puerta de
    // atras.
    return { productos: [], total: await prisma.producto.count({ where }) };
  }

  const [productos, total] = await Promise.all([
    prisma.producto.findMany({
      where,
      include: { stocks: { include: { sucursal: true } } },
      skip,
      take: limite,
      // Sin término de búsqueda se ordena por id, que es el orden en que el
      // seed coloca los escenarios de rotación (traslado y remate intercalados
      // en los primeros ids). Con término, alfabético: al buscar "pintura" el
      // usuario espera un listado legible, no el orden de carga.
      orderBy: buscar ? { nombre: "asc" } : { id: "asc" },
    }),
    prisma.producto.count({ where }),
  ]);

  // Campo aditivo: `ventasPorSucursal` se añade sin tocar `stocks` ni el resto
  // de la forma existente. Un producto sin ventas en la ventana recibe [].
  const ventas = await ventasPorSucursalDe(productos.map((p) => p.id));

  return {
    // `organizationId` se retira de la salida: es el identificador interno del
    // inquilino y quien consulta ya sabe de que organizacion es. Devolverlo solo
    // sirve para que alguien, algun dia, intente usarlo.
    productos: productos.map(({ organizationId: _org, ...p }) => ({
      ...p,
      ventasPorSucursal: ventas.get(p.id) ?? [],
    })),
    total,
  };
};

// ── 1b. LISTAR SUCURSALES ─────────────────────────────────────────────────────
//
// Existe porque la API no tenía forma de entregar las sucursales, y por eso el
// dashboard las llevaba escritas a mano: diez sedes panameñas de una versión
// anterior, con ids que en esta base apuntan a sucursales colombianas distintas.
// El resultado era que una venta se mostraba bajo una sede y descontaba stock
// de otra.
//
// Solo lectura y con el mínimo: id, código, nombre y ubicación. Nada de
// inventario, ventas ni precios — para eso hay otras rutas.
//
// Orden por id ascendente: es el que usó el seed al crearlas y el que asumen los
// escenarios de rotación, así que se mantiene estable entre llamadas.
export const listSucursales = async () => {
  return prisma.sucursal.findMany({
    // `ubicacion` se mantiene por compatibilidad con quien ya la lee; ciudad y
    // departamento son el dato estructurado, y son los que permiten agrupar por
    // zona sin partir texto por la coma.
    select: {
      id: true,
      codigo: true,
      nombre: true,
      ubicacion: true,
      ciudad: true,
      departamento: true,
    },
    orderBy: { id: "asc" },
  });
};

// ── 1b. UNA SUCURSAL POR SU CÓDIGO ────────────────────────────────────────────
/**
 * La sede con ese `codigo` dentro de la organización en contexto, o `null`.
 *
 * ── Por qué una búsqueda exacta y no un filtro sobre `listSucursales` ────────
 *
 * Porque quien llama es el agente, y lo que necesita es traducir "BOG-01" a un
 * id. Devolver la lista entera para que el modelo la recorra le entrega las 15
 * sedes cuando pidió una, y convierte cada pregunta por una sede en un volcado
 * del mapa de sedes de la organización.
 *
 * ── Dónde está el inquilino ──────────────────────────────────────────────────
 *
 * No está aquí, y no es un olvido. `Sucursal` figura en `MODELOS_CON_TENANT` y
 * `findFirst` en `CON_WHERE`, así que la extensión de Prisma añade
 * `organizationId` al `where` —y lo PISA si alguien lo trajera— antes de que la
 * consulta salga. Escribirlo a mano aquí daría la impresión de que protege esta
 * función, y dejaría de verse que quien protege es la extensión.
 *
 * ── La comparación es exacta, y distingue mayúsculas ─────────────────────────
 *
 * `=` en Postgres no normaliza. "bog-01" NO encuentra "BOG-01". Es deliberado:
 * una búsqueda insensible haría que dos sedes distintas con códigos que solo
 * difieren en la caja se resolvieran a la misma, y cuál gana dependería del
 * orden de las filas. El coste es que el modelo tiene que respetar la caja; lo
 * dice la descripción de la herramienta.
 *
 * `select` cerrado a tres columnas: el id para la herramienta siguiente, y el
 * código y el nombre para que el modelo pueda nombrar la sede sin inventársela.
 * Ni `ubicacion`, ni `ciudad`, ni `departamento`.
 */
export const findSucursalByCodigo = async (codigo: string) => {
  const limpio = codigo.trim();
  if (limpio === "") return null;
  return prisma.sucursal.findFirst({
    where: { codigo: limpio },
    select: { id: true, codigo: true, nombre: true },
  });
};

// ── 2. CONSULTAR STOCK DE UN PRODUCTO ─────────────────────────────────────────
export const findProductBySku = async (sku: string) => {
  const producto = await prisma.producto.findFirst({
    where: { sku: sku.trim() },
    include: { stocks: { include: { sucursal: true } } },
  });

  if (!producto) {
    throw new AppError(404, `❌ Producto con SKU "${sku}" no encontrado`);
  }

  return producto;
};

/**
 * Stock que se puede vender AHORA.
 *
 * `cantidad` es el stock fisico presente en la sede. De ahi hay que descontar
 * lo comprometido (`reservada`) y lo bloqueado (`cuarentena`): esas unidades
 * estan, pero no son vendibles. `enTransito` NO entra porque aun no ha
 * llegado; sumarlo permitiria vender mercancia que todavia viaja.
 *
 * Se calcula, nunca se almacena: un cuarto numero guardado seria un cuarto
 * numero que puede desincronizarse de los otros tres.
 */
export const disponibleDe = (i: {
  cantidad: number;
  reservada: number;
  cuarentena: number;
}): number => i.cantidad - i.reservada - i.cuarentena;

/** Valores admitidos en `MovimientoInventario.campoAfectado`. */
export type CampoStock = "cantidad" | "reservada" | "enTransito" | "cuarentena";

/**
 * Tipos de documento que puede referenciar un asiento del ledger.
 *
 * La base guarda `entidadTipo` como texto libre porque Prisma no tiene
 * relaciones polimorficas; este tipo es el que impide, desde TypeScript, que se
 * escriba una etiqueta inventada.
 */
export type EntidadLedger =
  | "VENTA"
  | "COMPRA"
  | "TRASLADO"
  | "CONTEO"
  | "MERMA"
  | "DEVOLUCION";

/**
 * Mensaje del 409 de concurrencia. Lo comparten `processVenta` y `adjustStock`:
 * las dos son escrituras sobre `Inventario` protegidas por la misma versión, y
 * quien pierde la carrera debe recibir la misma respuesta venga de donde venga.
 */
const CONFLICTO_CONCURRENTE =
  "El stock cambió mientras editabas. Vuelve a cargarlo e inténtalo de nuevo.";

// ── 3. VENDER PRODUCTO ─────────────────────────────────────────────────────────

/** Quién origina la venta. Solo alimenta el asiento del ledger. */
export interface ProcessVentaOptions {
  usuarioId?: number;
  /** Snapshot de identidad: sobrevive al borrado del usuario. */
  actor?: string;
  origenMovimiento?: OrigenMovimiento;
}

export const processVenta = async (
  sku: string,
  cantidadNum: number,
  sucursalId?: number,
  clienteId?: number,
  origen: OrigenVenta = OrigenVenta.OPERATIVA,
  opts: ProcessVentaOptions = {},
) => {
  const {
    usuarioId,
    actor = "system",
    origenMovimiento = OrigenMovimiento.API,
  } = opts;
  const producto = await prisma.producto.findFirst({
    where: { sku: sku.trim() },
    // `orderBy` explícito porque de este orden depende una decisión, no solo la
    // presentación: cuando la venta no indica sucursal, se toma la PRIMERA del
    // array con stock suficiente.
    //
    // Sin ordenar, ese "primera" era el orden en que PostgreSQL devolviera las
    // filas, que no está garantizado: cambia con el plan de acceso y con la
    // posición física de las filas. Se hizo visible al añadir el índice por
    // `productoId` —el plan pasó de recorrido secuencial a índice y el orden
    // cambió—, pero ya era arbitrario antes: cada `UPDATE` de stock mueve la
    // fila de sitio.
    //
    // Con `sucursalId` ascendente, la política queda enunciada y es reproducible:
    // «si no se indica sucursal, se vende desde la sede de menor id que tenga
    // stock suficiente». No es una regla comercial nueva; es la que ya había,
    // ahora dicha en voz alta.
    include: {
      stocks: { include: { sucursal: true }, orderBy: { sucursalId: "asc" } },
    },
  });

  if (!producto) {
    throw new AppError(404, `❌ Producto con SKU "${sku}" no encontrado`);
  }

  const stockTarget = sucursalId
    ? producto.stocks.find((s) => s.sucursalId === sucursalId)
    : producto.stocks.find((s) => disponibleDe(s) >= cantidadNum);

  if (!stockTarget) {
    throw new AppError(
      400,
      sucursalId
        ? `❌ Sucursal ${sucursalId} no tiene inventario de este producto`
        : `❌ Ninguna sucursal tiene ${cantidadNum} unidades disponibles`,
    );
  }

  // Se vende contra DISPONIBLE, no contra el stock físico. Las unidades
  // reservadas están aquí pero comprometidas, y las de cuarentena están aquí
  // pero bloqueadas: venderlas dejaría un compromiso sin respaldo.
  if (disponibleDe(stockTarget) < cantidadNum) {
    throw new AppError(
      400,
      `❌ Stock insuficiente en ${stockTarget.sucursal.nombre}. ` +
        `Disponible: ${disponibleDe(stockTarget)}` +
        (stockTarget.reservada || stockTarget.cuarentena
          ? ` (físico ${stockTarget.cantidad}, reservado ${stockTarget.reservada}, en cuarentena ${stockTarget.cuarentena})`
          : ""),
    );
  }

  if (clienteId !== undefined) {
    const cliente = await prisma.cliente.findUnique({
      where: { id: clienteId },
    });
    if (!cliente) throw new AppError(404, `Cliente ${clienteId} no encontrado`);
  }

  const total = +(producto.precio * cantidadNum).toFixed(2);

  const { stockActualizado, venta, movimiento } = await prisma.$transaction(
    async (tx) => {
      const stockFresh = await tx.inventario.findUnique({
        where: { id: stockTarget.id },
      });
      // Se relee dentro de la transaccion y se comprueba DISPONIBLE, no el
      // stock fisico: entre el chequeo de arriba y este punto alguien pudo
      // reservar unidades o mandarlas a cuarentena.
      if (!stockFresh || disponibleDe(stockFresh) < cantidadNum) {
        throw new AppError(
          409,
          "❌ Stock modificado concurrentemente. Reintenta la operación.",
        );
      }
      const cantidadAntes = stockFresh.cantidad;

      // Actualización CONDICIONADA a la versión leída, igual que `adjustStock`.
      //
      // Antes esto era un `update` normal que solo bajaba `cantidad`. Dejaba dos
      // agujeros a la vez:
      //
      //   · No tocaba `version`, así que una venta era invisible para el bloqueo
      //     optimista. Un operador con la pantalla de ajuste abierta leía la
      //     versión 3, se vendían unidades, y su ajuste con versión 3 seguía
      //     encajando: pisaba la venta sin que nadie se enterara. El asiento del
      //     ledger quedaba escrito, pero contando desde un stock que ya no era.
      //   · No comprobaba nada en el momento de escribir: entre la lectura
      //     `stockFresh` y el `update` cabía otra transacción.
      //
      // `updateMany` (y no `update`) porque devuelve `count`: 0 significa que la
      // fila ya no está en la versión que leímos. Un `update` normal lanzaría
      // P2025 sin distinguir "no existe" de "cambió".
      //
      // La condición `cantidad >= cantidadNum` es redundante mientras la versión
      // encaje, y va a propósito: hace imposible el stock negativo aunque un día
      // el contador de versión se reutilice o alguien lo reinicie a mano.
      const { count } = await tx.inventario.updateMany({
        where: {
          id: stockTarget.id,
          version: stockFresh.version,
          cantidad: { gte: cantidadNum },
        },
        data: {
          cantidad: { decrement: cantidadNum },
          version: { increment: 1 },
        },
      });
      if (count === 0) throw new AppError(409, CONFLICTO_CONCURRENTE);

      const stockActualizado = await tx.inventario.findUniqueOrThrow({
        where: { id: stockTarget.id },
      });
      const cantidadDespues = stockActualizado.cantidad;

      // Registro del historial dentro de la misma transacción: si falla, el
      // descuento de stock hace rollback (venta y stock quedan consistentes).
      const venta = await tx.venta.create({
        data: {
          productoId: producto.id,
          sucursalId: stockTarget.sucursalId,
          sku: producto.sku,
          nombre: producto.nombre,
          cantidad: cantidadNum,
          precioUnitario: producto.precio,
          // Snapshot del costo VIGENTE, congelado aqui dentro de la misma
          // transaccion. Sin el, el costo de ventas historico se calculaba con
          // el costo actual del producto y cambiaba solo al editar el catalogo.
          costoUnitario: producto.costo,
          total,
          clienteId: clienteId ?? null,
          origen,
        },
      });

      // Asiento del ledger, en la MISMA transacción. Hasta ahora una venta
      // movía stock sin dejar rastro: `TipoMovimiento.VENTA` existía en el enum
      // pero nadie lo escribía, así que `SUM(delta)` nunca podía cuadrar con
      // `Inventario.cantidad`. Mismo criterio fail-closed que `adjustStock`: un
      // movimiento de stock sin asiento no debe existir.
      const movimiento = await tx.movimientoInventario.create({
        data: {
          productoId: producto.id,
          sucursalId: stockTarget.sucursalId,
          tipo: TipoMovimiento.VENTA,
          cantidadAntes,
          delta: -cantidadNum,
          cantidadDespues,
          // Mueve stock FISICO, no reserva ni cuarentena: cuenta para la
          // reconciliacion de `cantidad`.
          campoAfectado: "cantidad" satisfies CampoStock,
          // Vinculo con el documento que lo origino. La Venta se acaba de crear
          // en esta misma transaccion, asi que el id existe con certeza.
          entidadTipo: "VENTA" satisfies EntidadLedger,
          entidadId: venta.id,
          motivo: `venta ${venta.id}`,
          usuarioId: usuarioId ?? null,
          actor,
          origen: origenMovimiento,
        },
      });

      return { stockActualizado, venta, movimiento };
    },
    TX_OPTS,
  );

  return { producto, stockTarget, stockActualizado, venta, movimiento };
};

// ── 4. AJUSTE MANUAL DE STOCK ─────────────────────────────────────────────────
export interface AdjustStockOptions {
  /**
   * Versión de `Inventario` que el cliente leyó. Si se envía, el ajuste solo se
   * aplica cuando la fila sigue en esa versión; si no, se lanza 409 en vez de
   * pisar el cambio ajeno. Omitirla mantiene el comportamiento legacy
   * (sobrescritura a ciegas), que sigue dejando asiento en el ledger.
   */
  version?: number;
  motivo?: string;
  usuarioId?: number;
  actor?: string;
  origen?: OrigenMovimiento;
}

export const adjustStock = async (
  sku: string,
  sucursalId: number,
  cantidadNum: number,
  opts: AdjustStockOptions = {},
) => {
  const {
    version,
    motivo = "ajuste manual",
    usuarioId,
    actor = "system",
    origen = OrigenMovimiento.API,
  } = opts;

  // Todo dentro de una transacción: si el asiento del ledger falla, el cambio de
  // stock revierte. Un ajuste sin rastro no debe existir (fail-closed). Es lo
  // contrario del ledger best-effort de MotorReglas, y es deliberado: allí el
  // asiento acompaña a una venta ya firme; aquí el ajuste ES el hecho a auditar.
  return prisma.$transaction(async (tx) => {
    // La validación va dentro de la transacción para cerrar la ventana en la que
    // alguien podría borrar la sucursal entre el chequeo y la escritura.
    const [producto, sucursal] = await Promise.all([
      tx.producto.findFirst({ where: { sku: sku.trim() } }),
      tx.sucursal.findUnique({ where: { id: sucursalId } }),
    ]);
    if (!producto) throw new AppError(404, `Producto "${sku}" no encontrado`);
    if (!sucursal) throw new AppError(404, "Sucursal no encontrada");

    const actual = await tx.inventario.findUnique({
      where: { sucursalId_productoId: { sucursalId, productoId: producto.id } },
    });

    const cantidadAntes = actual?.cantidad ?? 0;
    let inventario;

    if (!actual) {
      try {
        inventario = await tx.inventario.create({
          data: { sucursalId, productoId: producto.id, cantidad: cantidadNum },
        });
      } catch (err) {
        // P2002 en (sucursalId, productoId): otro proceso creó la fila entre
        // nuestra lectura y este insert. Es un conflicto de concurrencia, no un
        // error del cliente.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002"
        ) {
          throw new AppError(409, CONFLICTO_CONCURRENTE);
        }
        throw err;
      }
    } else if (version !== undefined) {
      // updateMany (no update) porque devuelve `count`: 0 significa que la fila
      // ya no está en la versión leída. Un `update` normal lanzaría P2025 sin
      // distinguir "no existe" de "cambió".
      const { count } = await tx.inventario.updateMany({
        where: { id: actual.id, version },
        data: { cantidad: cantidadNum, version: { increment: 1 } },
      });
      if (count === 0) throw new AppError(409, CONFLICTO_CONCURRENTE);

      inventario = await tx.inventario.findUniqueOrThrow({
        where: { id: actual.id },
      });
    } else {
      inventario = await tx.inventario.update({
        where: { id: actual.id },
        data: { cantidad: cantidadNum, version: { increment: 1 } },
      });
    }

    const movimiento = await tx.movimientoInventario.create({
      data: {
        productoId: producto.id,
        sucursalId,
        tipo: TipoMovimiento.AJUSTE,
        cantidadAntes,
        delta: cantidadNum - cantidadAntes,
        cantidadDespues: cantidadNum,
        motivo,
        usuarioId: usuarioId ?? null,
        actor,
        origen,
      },
    });

    return { producto, inventario, movimiento };
  }, TX_OPTS);
};

// ── 5. HISTORIAL DE VENTAS ─────────────────────────────────────────────────────
// ── Skills IA: consultas acotadas para el Agente (menos datos/tokens) ───────────
// Productos con stock por debajo de un umbral (alertas de reposición).
export const getProductosBajoStock = async (
  umbral: number,
  sucursalId?: number,
) => {
  const registros = await prisma.inventario.findMany({
    where: {
      cantidad: { lt: umbral },
      ...(sucursalId ? { sucursalId } : {}),
    },
    include: { producto: true, sucursal: true },
    orderBy: { cantidad: "asc" },
    take: 25,
  });
  return registros.map((r) => ({
    sku: r.producto.sku,
    nombre: r.producto.nombre,
    sucursal: r.sucursal.nombre,
    cantidad: r.cantidad,
  }));
};

// Resumen de ventas del día (opcionalmente por sucursal).
export const getResumenVentasHoy = async (sucursalId?: number) => {
  const inicio = new Date();
  inicio.setHours(0, 0, 0, 0);
  const where: Prisma.VentaWhereInput = {
    createdAt: { gte: inicio },
    ...(sucursalId ? { sucursalId } : {}),
  };
  const agg = await prisma.venta.aggregate({
    where,
    _count: { _all: true },
    _sum: { total: true, cantidad: true },
  });
  const ventas = agg._count._all;
  const monto = +(agg._sum.total ?? 0).toFixed(2);
  return {
    ventas,
    unidades: agg._sum.cantidad ?? 0,
    monto,
    ticketPromedio: ventas > 0 ? +(monto / ventas).toFixed(2) : 0,
  };
};

// ── 6. VENTAS POS DEL DÍA (MÓD 06) ─────────────────────────────────────────────
export const getVentasPOS = async (fecha?: string, sucursalId?: number) => {
  const base = fecha ? new Date(fecha) : new Date();
  const inicio = new Date(base);
  inicio.setHours(0, 0, 0, 0);
  const fin = new Date(base);
  fin.setHours(23, 59, 59, 999);

  const where: Prisma.VentaWhereInput = {
    origen: OrigenVenta.POS,
    createdAt: { gte: inicio, lte: fin },
    ...(sucursalId ? { sucursalId } : {}),
  };

  const [ventas, agg] = await Promise.all([
    prisma.venta.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { sucursal: true, cliente: true },
    }),
    prisma.venta.aggregate({
      where,
      _sum: { total: true },
      _count: { _all: true },
    }),
  ]);

  return {
    resumen: {
      cantidad: agg._count._all,
      monto: +(agg._sum.total ?? 0).toFixed(2),
    },
    ventas: ventas.map((v) => ({
      id: v.id,
      sku: v.sku,
      nombre: v.nombre,
      sucursal: v.sucursal.nombre,
      cliente: v.cliente?.nombre ?? null,
      cantidad: v.cantidad,
      precioUnitario: v.precioUnitario,
      total: v.total,
      createdAt: v.createdAt,
    })),
  };
};

export const getVentas = async (limit: number) => {
  const inicioDia = new Date();
  inicioDia.setHours(0, 0, 0, 0);

  const [ventas, resumen, totalSucursales] = await Promise.all([
    prisma.venta.findMany({
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { sucursal: true },
    }),
    prisma.venta.aggregate({
      where: { createdAt: { gte: inicioDia } },
      _count: { _all: true },
      _sum: { total: true },
    }),
    prisma.sucursal.count(),
  ]);

  return {
    resumenHoy: {
      cantidad: resumen._count._all,
      monto: +(resumen._sum.total ?? 0).toFixed(2),
    },
    totalSucursales,
    ventas: ventas.map((v) => ({
      id: v.id,
      sku: v.sku,
      nombre: v.nombre,
      sucursal: v.sucursal.nombre,
      cantidad: v.cantidad,
      precioUnitario: v.precioUnitario,
      total: v.total,
      createdAt: v.createdAt,
    })),
  };
};
