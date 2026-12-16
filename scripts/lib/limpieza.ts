import type { PrismaClient } from "@prisma/client";

/**
 * Limpieza del dataset comercial antes de una regeneración completa.
 *
 * ── Por qué existe como módulo aparte ────────────────────────────────────────
 *
 * Vivía dentro de `seed_sintetico_15000.ts`, que ejecuta `main()` al importarse:
 * no había forma de probarla sin sembrar 15.000 productos. Y justamente por no
 * poder probarla se coló el fallo que costó una regeneración de la demo.
 *
 * ── El fallo que motiva este archivo ─────────────────────────────────────────
 *
 * `Cliente` NO se borraba. La idea era que el seed comercial fuese "aditivo", y
 * en una base recién creada eso no se notaba: 0 clientes existentes + 200
 * creados = 200. Pero la demo ya tenía 200, y el seed comercial crea 200
 * SIEMPRE, sin comprobar cuántos hay. Resultado: 400 clientes, la mitad sin
 * territorio y sin una sola venta.
 *
 * El ensayo nunca lo detectó porque cada ciclo hacía `DROP DATABASE` y partía de
 * cero. La primera base poblada contra la que se ejecutó fue la de demo.
 *
 * Ahora una regeneración es TOTAL: se borran también los clientes. Deja de ser
 * cierto que el seed comercial sea aditivo, pero es que en la práctica ya no lo
 * era: creaba duplicados en vez de añadir.
 *
 * ── Qué NO se toca ───────────────────────────────────────────────────────────
 *
 * `Usuario`, `Rol`, `Permiso`, `RolesPermisos` y `CIMetrics` quedan intactos: no
 * son datos comerciales, y borrarlos dejaría el sistema sin acceso. De `Usuario`
 * solo se desvincula la sucursal, porque la sede a la que apunta va a
 * desaparecer.
 */

/**
 * Orden de borrado. Cada línea depende de la anterior por clave foránea; una
 * permutación distinta falla contra PostgreSQL, no en silencio.
 *
 *   Recomendacion        → Alerta, Traslado, OrdenCompra, Producto, Sucursal, Cliente
 *   Alerta               → Producto, Sucursal, Cliente
 *   Traslado             → Producto, Sucursal
 *   DetalleCompra        → OrdenCompra
 *   OrdenCompra          → Proveedor, Sucursal
 *   MovimientoInventario → Producto, Sucursal, Usuario
 *   Venta                → Producto, Sucursal, Cliente
 *   Inventario           → Producto, Sucursal
 *   Producto             —
 *   Cliente              → Sucursal        (después de Venta, antes de Sucursal)
 *   Sucursal             —                 (Usuario se desvincula antes)
 *   Proveedor            —
 *
 * ── Por qué las tres primeras van antes que nada ─────────────────────────────
 *
 * `Alerta` y `Recomendacion` caerían solas por CASCADE al borrar productos y
 * sedes, pero `Traslado` NO: sus claves foráneas son RESTRICT a propósito,
 * porque un traslado es la prueba de que unas unidades se movieron y no puede
 * desaparecer como efecto colateral de borrar un catálogo. Si no se borra aquí,
 * la limpieza falla en `producto` con una violación de clave foránea.
 *
 * Y se borran en ese orden entre sí porque `Recomendacion` apunta a las otras
 * dos: al revés, los `SET NULL` dejarían recomendaciones sin origen justo antes
 * de borrarlas, que es trabajo inútil.
 */
export const ORDEN_BORRADO = [
  "recomendacion",
  "alerta",
  "traslado",
  "detalleCompra",
  "ordenCompra",
  "movimientoInventario",
  "venta",
  "inventario",
  "producto",
  "cliente",
  "sucursal",
  "proveedor",
] as const;

/**
 * Secuencias que se reinician.
 *
 * Sin esto, cada re-seed desplaza los ids: en la segunda pasada las sucursales
 * pasaban a 16..30 y los productos a 15001..30000. El dashboard referencia las
 * sucursales por id (1..15) y los escenarios de rotación asumen ids 1..500, así
 * que el desplazamiento rompía ambas cosas sin dar ningún error.
 *
 * `Cliente_id_seq` faltaba: cuando los clientes no se borraban, reiniciarla
 * habría provocado colisiones de clave primaria. Ahora que se borran, es
 * obligatoria — si no, los clientes nuevos empezarían en 201.
 */
export const SECUENCIAS_DATASET = [
  "Alerta_id_seq",
  "Recomendacion_id_seq",
  "Traslado_id_seq",
  "Sucursal_id_seq",
  "Producto_id_seq",
  "Inventario_id_seq",
  "Venta_id_seq",
  "MovimientoInventario_id_seq",
  "Cliente_id_seq",
  "OrdenCompra_id_seq",
  "DetalleCompra_id_seq",
  "Proveedor_id_seq",
] as const;

/** Conteos que quedan tras la limpieza; todos deben ser 0. */
export interface ResultadoLimpieza {
  producto: number;
  sucursal: number;
  inventario: number;
  venta: number;
  cliente: number;
  movimiento: number;
  proveedor: number;
  ordenCompra: number;
}

/**
 * Borra el dataset comercial completo y reinicia sus secuencias.
 *
 * Idempotente: correrla dos veces seguidas es seguro y deja el mismo estado.
 * Funciona igual contra una base vacía que contra una poblada — que es
 * exactamente la propiedad que faltaba.
 */
export async function limpiarDatasetComercial(
  prisma: PrismaClient,
  log: (mensaje: string) => void = () => {},
): Promise<ResultadoLimpieza> {
  log(
    "🧹 Limpiando dataset comercial (compras → movimientos → ventas → inventario → productos → clientes → sucursales)...",
  );

  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.producto.deleteMany();

  // Después de Venta (que lo referencia) y antes de Sucursal (a la que apunta).
  await prisma.cliente.deleteMany();

  // Los usuarios NO se borran: son acceso, no dataset. Solo se desvincula la
  // sucursal, que está a punto de desaparecer.
  await prisma.usuario.updateMany({ data: { sucursalId: null } });

  await prisma.sucursal.deleteMany();
  await prisma.proveedor.deleteMany();

  for (const secuencia of SECUENCIAS_DATASET) {
    await prisma.$executeRawUnsafe(
      `ALTER SEQUENCE "${secuencia}" RESTART WITH 1`,
    );
  }

  // Se devuelven los conteos en vez de confiar en que el borrado funcionó. Si
  // alguno no es 0, quien llama puede abortar antes de sembrar encima.
  //
  // Secuenciales y no en `Promise.all` a propósito: son ocho consultas de
  // milisegundos y el paralelismo no aporta nada, pero sí abría una carrera.
  // Los ficheros de prueba comparten el PrismaClient singleton y algunos lo
  // desconectan en su `afterAll`; lanzar ocho consultas a la vez justo después
  // de una desconexión hacía fallar la reconexión de forma intermitente.
  const resultado: ResultadoLimpieza = {
    producto: await prisma.producto.count(),
    sucursal: await prisma.sucursal.count(),
    inventario: await prisma.inventario.count(),
    venta: await prisma.venta.count(),
    cliente: await prisma.cliente.count(),
    movimiento: await prisma.movimientoInventario.count(),
    proveedor: await prisma.proveedor.count(),
    ordenCompra: await prisma.ordenCompra.count(),
    alerta: await prisma.alerta.count(),
    recomendacion: await prisma.recomendacion.count(),
    traslado: await prisma.traslado.count(),
  };

  const sucias = Object.entries(resultado).filter(([, n]) => n !== 0);
  if (sucias.length) {
    throw new Error(
      `La limpieza dejó filas sin borrar: ${sucias
        .map(([t, n]) => `${t}=${n}`)
        .join(", ")}. No se siembra encima de un estado sucio.`,
    );
  }

  log("   ✔ dataset vacío · secuencias de id reiniciadas");
  return resultado;
}
