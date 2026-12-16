import "dotenv/config";
import {
  PrismaClient,
  OrigenVenta,
  TipoMovimiento,
  OrigenMovimiento,
} from "@prisma/client";
import {
  assertLocalDb as guardarBaseDelPiloto,
  BASE_DEMO,
} from "./db-guard";
import { crearRng, resolverSemilla, type Rng } from "./lib/prng";
import {
  resolverFechaReferencia,
  ZONA_HORARIA,
} from "./lib/fecha-referencia";
import { SEDES, N_SEDES, validarPesos } from "./lib/sedes";
import { limpiarDatasetComercial } from "./lib/limpieza";
import {
  N_PRODUCTOS,
  N_DESBALANCE,
  N_REMATE,
  N_ROTANTES,
  VENTANA_COMERCIAL_DIAS,
  VENTANA_ROTACION_DIAS as VENTANA_DIAS,
} from "./lib/catalogo";

// ─────────────────────────────────────────────────────────────────────────────
// SEED SINTÉTICO DE ESCALA — 15.000 productos · 15 sucursales · inventario completo
//
// Objetivo: certificar el Bot de Inventario a escala en la BD LOCAL de desarrollo.
// - NO toca el schema ni las rutas.
// - NO reemplaza el seed original de 1.109 (ese sigue disponible: npm run db:seed:data).
// - Solo datos SINTÉTICOS. Guard de seguridad: se niega a correr contra una BD no local.
//
// Ejecutar:  npm run db:seed:sintetico -- --semilla=20260903
//            (contra la demo hace falta además --confirmar-demo)
//
// ── Determinismo ─────────────────────────────────────────────────────────────
//
// Ninguna decisión sale del generador global de JavaScript: todo pasa por un
// PRNG sembrado, así que la misma semilla produce la misma base. Las FECHAS se
// anclan al inicio del día natural en curso, no al instante actual: han de ser
// recientes —la rotación del dashboard mira los últimos 30 días— pero también
// que dos corridas del mismo día coincidan exactamente.
//
// ── Ledger ───────────────────────────────────────────────────────────────────
//
// Cada celda (producto, sucursal) recibe un asiento de apertura por el stock que
// entró, y cada línea de venta el suyo. La invariante es:
//
//     SUM(MovimientoInventario.delta) por celda  ==  Inventario.cantidad
//
// Por eso el inventario se planifica ANTES de escribirse: la cantidad final es
// el stock inicial menos lo vendido, y ambas cifras tienen que salir de la misma
// pasada o el ledger no cuadraría.
// ─────────────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient();

// ── Parámetros ───────────────────────────────────────────────────────────────
// N_PRODUCTOS, los tamaños de escenario y las ventanas viven en
// scripts/lib/catalogo.ts: el seed comercial necesita los mismos números y no
// puede importarlos de aquí, porque este archivo ejecuta main() al cargarse.
const N_VENTAS = 3_000;
const N_ORDENES_COMPRA = 30;
const BATCH_PRODUCTOS = 1_000;
const BATCH_INVENTARIO = 5_000;
const BATCH_MOVIMIENTOS = 5_000;

// Distribución de stock (para poder probar low_stock / out_of_stock):
const PCT_AGOTADO = 0.06; // ~6% en 0 unidades
const PCT_BAJO = 0.12; // ~12% en 1..5 unidades (umbral típico)
const STOCK_MAX = 2_000;

// ── Escenarios de rotación ───────────────────────────────────────────────────
//
// El dashboard clasifica cada (producto, sucursal) por DÍAS DE COBERTURA:
//   diasCobertura = stock / (ventasUltimos30d / 30)
//   ALTA ≤ 30 d · MEDIA ≤ 90 d · BAJA ≤ 180 d · NULA > 180 d o sin ventas
//
// Despejando: para ALTA hacen falta ventas ≥ stock, y para MEDIA ventas ≥
// stock/3. Con el stock aleatorio de 6..2000 y 3.000 ventas repartidas entre
// 225.000 celdas, la cobertura mediana salía en 5.340 días y TODO caía en NULA.
// Por eso estos escenarios fijan stock y ventas a la vez sobre celdas concretas,
// en vez de limitarse a añadir ventas al azar.
//
// Los productos de escenario ocupan los PRIMEROS ids del catálogo y se
// INTERCALAN (impares = traslado, pares = remate) para que la primera página de
// /api/buscar —que devuelve 5 filas por defecto— muestre los dos casos.
// N_DESBALANCE, N_REMATE y N_ROTANTES se importan de ./lib/catalogo, igual que
// las dos ventanas: las ventas de escenario se quedan dentro de los 30 días de
// la rotación, y las de fondo se reparten en 180 para que el histórico tenga
// profundidad y los informes por fecha muestren algo más que un único día.
const BATCH_VENTAS = 5_000;

// ── Vocabulario para nombres realistas (categoría embebida en el nombre) ──────
const CATEGORIAS = [
  "Ferretería",
  "Limpieza",
  "Abarrotes",
  "Electrónica",
  "Hogar",
  "Jardín",
  "Automotriz",
  "Oficina",
  "Salud",
  "Belleza",
  "Deportes",
  "Bebé",
];
const ADJETIVOS = [
  "Premium",
  "Industrial",
  "Compacto",
  "Reforzado",
  "Eco",
  "Pro",
  "Clásico",
  "Ultra",
  "Max",
  "Básico",
];
const OBJETOS = [
  "Taladro",
  "Detergente",
  "Aceite",
  "Cable",
  "Foco",
  "Manguera",
  "Filtro",
  "Cuaderno",
  "Guante",
  "Shampoo",
  "Balón",
  "Pañal",
  "Martillo",
  "Escoba",
  "Batería",
  "Sensor",
  "Cepillo",
  "Tornillo",
  "Pintura",
  "Adaptador",
];
const PRESENTA = [
  "x1",
  "x6",
  "x12",
  "450g",
  "1L",
  "5L",
  "Kit",
  "Pack",
  "Caja",
  "Unidad",
];

// ── Aleatoriedad sembrada ────────────────────────────────────────────────────
//
// `rng` se inicializa en main(), después de resolver la semilla. Se declara
// aquí para que las funciones de módulo lo vean, pero NO se usa antes de que
// main() lo asigne: hacerlo lanzaría, que es mejor que sembrar en silencio con
// una semilla distinta de la anunciada.
let rng: Rng;

/**
 * Ancla temporal: el inicio del día natural en curso.
 *
 * `Date.now()` haría que dos corridas del mismo día produjeran marcas distintas
 * y el resumen agregado dejara de ser comparable. Una fecha fija en el código
 * haría lo contrario: con el paso de las semanas las ventas saldrían de la
 * ventana de 30 días y la rotación del dashboard se quedaría vacía. El inicio
 * del día es el punto medio que satisface las dos cosas.
 */
/** Identifica la logica que genero el dataset. Cambia cuando cambia el seed. */
const VERSION_SEED = "sintetico-15000/v2-fecha-referencia";

const { ancla: ANCLA, iso: FECHA_REFERENCIA_ISO, explicita: FECHA_EXPLICITA } =
  resolverFechaReferencia();

/** Instante dentro de los últimos `dias` días, con hora del día incluida. */
const fechaAtras = (dias: number) =>
  new Date(ANCLA - rng.rndInt(0, dias - 1) * 86_400_000 - rng.rndInt(0, 86_399) * 1_000);

/** Instante aleatorio dentro de la ventana de rotación. */
const fechaEnVentana = () => fechaAtras(VENTANA_DIAS);

// El guard vive en scripts/db-guard.ts, como función pura, para poder probarlo
// sin entorno, sin .env y sin PostgreSQL.
//
// La versión anterior estaba aquí dentro y comprobaba SOLO el host: bastaba con
// que la URL apuntara a localhost. Eso dejaba pasar el caso peligroso de
// verdad, porque `plataforma` también está en localhost — un DATABASE_URL mal
// puesto habría borrado siete tablas de Plataforma sin que el guard dijera nada.
// Ahora se exigen host, puerto y nombre de base a la vez, y la base de demo
// necesita además la bandera --confirmar-demo.
function assertLocalDb(): string {
  try {
    return guardarBaseDelPiloto(process.env.DATABASE_URL, process.argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

async function limpiar() {
  // La limpieza vive en scripts/lib/limpieza.ts, como funcion exportada, para
  // poder probarla sin sembrar 15.000 productos. Estaba aqui dentro y por eso
  // no tenia prueba: el fallo de los clientes duplicados se descubrio contra la
  // demo, no en el ensayo.
  await limpiarDatasetComercial(prisma, (m) => console.log(m));
}

// Las 15 sedes viven en scripts/lib/sedes.ts, como catálogo único. Estaban aquí
// dentro, y en paralelo `src/seed_sucursales.ts` mantenía otro catálogo con diez
// sedes panameñas que podía reintroducirlas con solo ejecutarse. Aquel archivo
// se ha eliminado; este importa el catálogo en vez de copiarlo.
async function crearSucursales() {
  console.log(`🏢 Creando ${N_SEDES} sucursales...`);
  const sucursales = [];
  for (const s of SEDES) {
    const creada = await prisma.sucursal.create({
      data: {
        codigo: s.codigo,
        nombre: s.nombre,
        ciudad: s.ciudad,
        departamento: s.departamento,
        // Se sigue componiendo por compatibilidad: hay consumidores que leen
        // `ubicacion`. El dato con el que se agrupa es ciudad/departamento.
        ubicacion: `${s.ciudad}, ${s.departamento}`,
      },
    });
    sucursales.push(creada);
  }
  return sucursales;
}

async function crearProductos() {
  console.log(
    `📦 Generando ${N_PRODUCTOS} productos (lotes de ${BATCH_PRODUCTOS})...`,
  );
  for (let start = 0; start < N_PRODUCTOS; start += BATCH_PRODUCTOS) {
    const lote = [];
    for (
      let i = start;
      i < Math.min(start + BATCH_PRODUCTOS, N_PRODUCTOS);
      i++
    ) {
      const n = i + 1;
      const cat = rng.pick(CATEGORIAS);
      const nombre = `[${cat}] ${rng.pick(ADJETIVOS)} ${rng.pick(OBJETOS)} ${rng.pick(PRESENTA)}`;
      const costo = rng.money(rng.rnd(1, 500));
      const precio = rng.money(costo * rng.rnd(1.2, 1.5)); // margen 20–50%
      lote.push({
        sku: "SKU-" + String(n).padStart(6, "0"),
        nombre,
        descripcion: cat,
        costo,
        precio,
      });
    }
    await prisma.producto.createMany({ data: lote, skipDuplicates: true });
    process.stdout.write(
      `   ${Math.min(start + BATCH_PRODUCTOS, N_PRODUCTOS)}/${N_PRODUCTOS}\r`,
    );
  }
  console.log("\n   ✔ productos creados");
}

function cantidadStock(): number {
  const r = rng.rnd(0, 1);
  if (r < PCT_AGOTADO) return 0;
  if (r < PCT_AGOTADO + PCT_BAJO) return rng.rndInt(1, 5);
  return rng.rndInt(6, STOCK_MAX);
}

// ── Escenarios de rotación ───────────────────────────────────────────────────

type ProdMin = {
  id: number;
  sku: string;
  nombre: string;
  precio: number;
  costo: number;
};
type VentaPlan = {
  productoId: number;
  sucursalId: number;
  sku: string;
  nombre: string;
  cantidad: number;
  precioUnitario: number;
  // Snapshot del costo vigente, igual que hace processVenta. Sin el, las ventas
  // sembradas quedarian sin costo y el margen historico no se podria calcular.
  costoUnitario: number;
  total: number;
  origen: OrigenVenta;
  createdAt: Date;
};

const claveCelda = (productoId: number, sucursalId: number) =>
  `${productoId}:${sucursalId}`;

/**
 * Pesos comerciales indexados por id de sucursal. Se construye una vez, tras
 * crear las sedes, porque hasta entonces no se conocen los ids reales.
 */
let pesoPorSucursal = new Map<number, number>();

/**
 * `n` sucursales DISTINTAS, inclinadas por peso comercial.
 *
 * Antes era uniforme, y por eso Buenaventura acababa con tantas ventas como
 * Bogotá Centro. El muestreo sin reemplazo no clava las proporciones —las
 * comprime hacia la uniforme según crece `n`—, así que el ajuste fino del
 * reparto no depende de esta función sino de las cuotas del seed comercial.
 */
function elegirSucursales(disponibles: number[], n: number): number[] {
  const pesos = disponibles.map((id) => pesoPorSucursal.get(id) ?? 1);
  return rng.muestraPonderada(disponibles, pesos, n);
}

/** Reparte `unidades` en filas de venta de tamaño realista (1–12 u.). */
function filasDeVenta(unidades: number): number[] {
  const filas: number[] = [];
  let restante = unidades;
  while (restante > 0) {
    const q = Math.min(restante, rng.rndInt(1, 12));
    filas.push(q);
    restante -= q;
  }
  return filas;
}

/**
 * Construye los overrides de inventario y el plan de ventas que producen casos
 * reconocibles de traslado y de remate. Devuelve datos, no escribe en la BD:
 * el inventario se crea después con estos valores ya aplicados, evitando 8.000
 * UPDATE de ida y vuelta contra Postgres.
 */
function construirEscenarios(productos: ProdMin[], sucursalIds: number[]) {
  const overrides = new Map<string, number>();
  const plan: VentaPlan[] = [];
  const dist = { alta: 0, media: 0, bajaOnula: 0 };

  const venderEn = (p: ProdMin, sucursalId: number, unidades: number) => {
    for (const q of filasDeVenta(unidades)) {
      plan.push({
        productoId: p.id,
        sucursalId,
        sku: p.sku,
        nombre: p.nombre,
        cantidad: q,
        precioUnitario: p.precio,
        costoUnitario: p.costo,
        total: rng.money(p.precio * q),
        origen: rng.chance(0.3) ? OrigenVenta.POS : OrigenVenta.OPERATIVA,
        createdAt: fechaEnVentana(),
      });
    }
  };

  /** Ventas necesarias para que `stock` cubra exactamente `dias`. */
  const unidadesPara = (stock: number, dias: number) =>
    Math.max(1, Math.round((stock * VENTANA_DIAS) / dias));

  // ── Grupo 1 y 2, intercalados en los primeros ids ──────────────────────────
  const nEscenario = N_DESBALANCE + N_REMATE;
  for (let i = 0; i < nEscenario && i < productos.length; i++) {
    const p = productos[i];

    if (i % 2 === 0) {
      // TRASLADO: 1–2 sucursales que rotan + 1–3 con stock parado.
      const calientes = elegirSucursales(sucursalIds, rng.rndInt(1, 2));
      const resto = sucursalIds.filter((s) => !calientes.includes(s));
      const parados = elegirSucursales(resto, rng.rndInt(1, 3));

      for (const s of calientes) {
        const stock = rng.rndInt(30, 120);
        overrides.set(claveCelda(p.id, s), stock);
        const dias = rng.chance(0.5) ? rng.rndInt(8, 28) : rng.rndInt(35, 85);
        venderEn(p, s, unidadesPara(stock, dias));
        dias <= 30 ? dist.alta++ : dist.media++;
      }
      for (const s of parados) {
        // Stock alto y CERO ventas: cobertura infinita → NULA.
        overrides.set(claveCelda(p.id, s), rng.rndInt(400, 900));
        dist.bajaOnula++;
      }
    } else {
      // REMATE: stock repartido y 0–2 unidades vendidas en 30 días, de modo que
      // ninguna sucursal pueda alcanzar ALTA ni MEDIA.
      for (const s of elegirSucursales(sucursalIds, rng.rndInt(5, 9))) {
        const stock = rng.rndInt(300, 800);
        overrides.set(claveCelda(p.id, s), stock);
        if (rng.chance(0.4)) venderEn(p, s, rng.rndInt(1, 2)); // ≥ 4.500 d
        dist.bajaOnula++;
      }
    }
  }

  // ── Grupo 3: rotación variada, la cola larga realista ──────────────────────
  for (let i = nEscenario; i < nEscenario + N_ROTANTES && i < productos.length; i++) {
    const p = productos[i];
    for (const s of elegirSucursales(sucursalIds, rng.rndInt(2, 5))) {
      const rapido = rng.chance(0.25);
      // Las celdas rápidas llevan stock bajo a propósito: con stock alto harían
      // falta miles de unidades vendidas para bajar de 30 días de cobertura.
      const stock = rapido ? rng.rndInt(20, 90) : rng.rndInt(150, 500);
      const dias = rapido ? rng.rndInt(15, 90) : rng.rndInt(120, 500);
      overrides.set(claveCelda(p.id, s), stock);
      venderEn(p, s, unidadesPara(stock, dias));
      if (dias <= 30) dist.alta++;
      else if (dias <= 90) dist.media++;
      else dist.bajaOnula++;
    }
  }

  return { overrides, plan, dist, idsEscenario: nEscenario };
}

/**
 * Ventas de fondo: catálogo largo, sin cliente (mostrador) y repartidas en la
 * ventana comercial de 180 días.
 *
 * Devuelve el plan en vez de escribirlo. Antes insertaba directamente y sin
 * `createdAt`, así que las 3.000 ventas heredaban `now()` y caían todas en el
 * mismo instante; además el ledger no podía contarlas porque se generaban
 * después del inventario.
 */
function construirVentasFondo(
  sucursalIds: number[],
  productos: ProdMin[],
): VentaPlan[] {
  const plan: VentaPlan[] = [];
  for (let i = 0; i < N_VENTAS; i++) {
    const p = productos[rng.rndInt(0, productos.length - 1)];
    const cantidad = rng.rndInt(1, 8);
    plan.push({
      productoId: p.id,
      sucursalId: elegirSucursales(sucursalIds, 1)[0],
      sku: p.sku,
      nombre: p.nombre,
      cantidad,
      precioUnitario: p.precio,
      costoUnitario: p.costo,
      total: rng.money(p.precio * cantidad),
      origen: rng.chance(0.3) ? OrigenVenta.POS : OrigenVenta.OPERATIVA,
      createdAt: fechaAtras(VENTANA_COMERCIAL_DIAS),
    });
  }
  return plan;
}

/** Agrupa las ventas por celda y las deja ordenadas por fecha ascendente. */
function indexarPorCelda(ventas: VentaPlan[]): Map<string, VentaPlan[]> {
  const idx = new Map<string, VentaPlan[]>();
  for (const v of ventas) {
    const k = claveCelda(v.productoId, v.sucursalId);
    const lista = idx.get(k);
    if (lista) lista.push(v);
    else idx.set(k, [v]);
  }
  for (const lista of idx.values()) {
    lista.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }
  return idx;
}

/**
 * Decide la cantidad FINAL de cada celda: la que quedará en `Inventario`.
 *
 * Los escenarios de rotación fijan su stock; el resto del catálogo sigue la
 * distribución aleatoria de siempre. No escribe nada: devolver el mapa permite
 * que el inventario y el ledger salgan de los mismos números.
 */
function planificarInventario(
  productoIds: number[],
  sucursalIds: number[],
  overrides: Map<string, number>,
) {
  const celdas = new Map<string, number>();
  const dist = { agotado: 0, bajo: 0, normal: 0 };

  for (const productoId of productoIds) {
    for (const sucursalId of sucursalIds) {
      const clave = claveCelda(productoId, sucursalId);
      const cantidad = overrides.get(clave) ?? cantidadStock();
      if (cantidad === 0) dist.agotado++;
      else if (cantidad <= 5) dist.bajo++;
      else dist.normal++;
      celdas.set(clave, cantidad);
    }
  }
  return { celdas, dist };
}

async function escribirInventario(celdas: Map<string, number>) {
  console.log(`📊 Escribiendo inventario (${celdas.size} filas)...`);
  let buffer: { sucursalId: number; productoId: number; cantidad: number }[] = [];
  let insertadas = 0;

  for (const [clave, cantidad] of celdas) {
    const [productoId, sucursalId] = clave.split(":").map(Number);
    buffer.push({ sucursalId, productoId, cantidad });
    if (buffer.length >= BATCH_INVENTARIO) {
      await prisma.inventario.createMany({ data: buffer, skipDuplicates: true });
      insertadas += buffer.length;
      buffer = [];
      process.stdout.write(`   ${insertadas}/${celdas.size}\r`);
    }
  }
  if (buffer.length) {
    await prisma.inventario.createMany({ data: buffer, skipDuplicates: true });
  }
  console.log(`\n   ✔ inventario creado`);
}

/** Inserta un plan de ventas por lotes. */
async function escribirVentas(plan: VentaPlan[], etiqueta: string) {
  console.log(`🎯 Insertando ${plan.length} ventas (${etiqueta})...`);
  for (let i = 0; i < plan.length; i += BATCH_VENTAS) {
    await prisma.venta.createMany({ data: plan.slice(i, i + BATCH_VENTAS) });
    process.stdout.write(
      `   ${Math.min(i + BATCH_VENTAS, plan.length)}/${plan.length}\r`,
    );
  }
  console.log("\n   ✔ ventas creadas");
}

/**
 * Escribe el ledger que explica el inventario recién creado.
 *
 * Por celda: un asiento de apertura (COMPRA) por el stock que entró, y un
 * asiento de VENTA por cada línea, en orden cronológico y arrastrando el saldo.
 * Así cada fila es autoverificable —el "antes" de una coincide con el "después"
 * de la anterior— y se cumple SUM(delta) == Inventario.cantidad.
 *
 * Las celdas cuyo stock inicial es 0 y no tuvieron ventas no generan asiento:
 * un movimiento de delta 0 no explica nada y serían ~13.500 filas de ruido.
 * La invariante se mantiene igual, porque 0 == 0.
 */
async function escribirLedgerSeed(
  celdas: Map<string, number>,
  ventasPorCelda: Map<string, VentaPlan[]>,
) {
  console.log("📒 Escribiendo asientos del ledger (apertura + ventas)...");
  const fechaApertura = new Date(ANCLA - VENTANA_COMERCIAL_DIAS * 86_400_000);

  type Asiento = {
    productoId: number;
    sucursalId: number;
    tipo: TipoMovimiento;
    cantidadAntes: number;
    delta: number;
    cantidadDespues: number;
    motivo: string;
    actor: string;
    origen: OrigenMovimiento;
    createdAt: Date;
    campoAfectado: string;
  };

  let buffer: Asiento[] = [];
  let escritos = 0;

  const volcar = async () => {
    if (!buffer.length) return;
    await prisma.movimientoInventario.createMany({ data: buffer });
    escritos += buffer.length;
    buffer = [];
    process.stdout.write(`   ${escritos} asientos\r`);
  };

  for (const [clave, cantidadFinal] of celdas) {
    const [productoId, sucursalId] = clave.split(":").map(Number);
    const ventas = ventasPorCelda.get(clave) ?? [];
    const vendido = ventas.reduce((a, v) => a + v.cantidad, 0);
    const inicial = cantidadFinal + vendido;

    if (inicial > 0) {
      buffer.push({
        productoId,
        sucursalId,
        tipo: TipoMovimiento.COMPRA,
        cantidadAntes: 0,
        delta: inicial,
        cantidadDespues: inicial,
        motivo: "carga inicial de inventario (seed)",
        actor: "seed",
        origen: OrigenMovimiento.SEED,
        createdAt: fechaApertura,
        // Stock fisico: cuenta para la reconciliacion de `cantidad`.
        // Sin entidad: una apertura no viene de ningun documento.
        campoAfectado: "cantidad",
      });
    }

    let saldo = inicial;
    for (const v of ventas) {
      buffer.push({
        productoId,
        sucursalId,
        tipo: TipoMovimiento.VENTA,
        cantidadAntes: saldo,
        delta: -v.cantidad,
        cantidadDespues: saldo - v.cantidad,
        motivo: "venta sintética (seed)",
        actor: "seed",
        origen: OrigenMovimiento.SEED,
        createdAt: v.createdAt,
        campoAfectado: "cantidad",
      });
      saldo -= v.cantidad;
    }

    if (buffer.length >= BATCH_MOVIMIENTOS) await volcar();
  }
  await volcar();
  console.log(`\n   ✔ ${escritos} asientos escritos`);
  return escritos;
}

async function crearCompras(
  sucursalIds: number[],
  productos: { id: number }[],
) {
  console.log(
    `🚚 Generando proveedores + ${N_ORDENES_COMPRA} órdenes de compra...`,
  );
  const proveedores = [];
  for (let i = 1; i <= 8; i++) {
    proveedores.push(
      await prisma.proveedor.create({
        data: {
          nombre: `Proveedor Sintético ${i}`,
          tipo: rng.pick(["MAYORISTA", "DISTRIBUIDOR", "IMPORTADOR"]),
        },
      }),
    );
  }
  for (let i = 0; i < N_ORDENES_COMPRA; i++) {
    const nLineas = rng.rndInt(2, 6);
    let total = 0;
    const detalles = [];
    for (let l = 0; l < nLineas; l++) {
      const p = productos[rng.rndInt(0, productos.length - 1)];
      const cantidad = rng.rndInt(10, 200);
      const costoUnitario = rng.money(rng.rnd(1, 400));
      total += cantidad * costoUnitario;
      detalles.push({ productoId: p.id, cantidad, costoUnitario });
    }
    // Quedan en PENDIENTE: no mueven stock, así que no generan asiento. El
    // asiento de COMPRA lo escribe `recibirOrdenCompra` cuando se reciben.
    await prisma.ordenCompra.create({
      data: {
        proveedorId: proveedores[rng.rndInt(0, proveedores.length - 1)].id,
        sucursalId: elegirSucursales(sucursalIds, 1)[0],
        total: rng.money(total),
        detalles: { create: detalles },
      },
    });
  }
  console.log("   ✔ compras creadas");
}

async function main() {
  const base = assertLocalDb();
  validarPesos();

  const semilla = resolverSemilla();
  rng = crearRng(semilla);

  const t0 = Date.now();
  console.log("🚀 SEED SINTÉTICO DE ESCALA — inicio");
  // Se anuncian destino y semilla ANTES de borrar nada: un destino equivocado
  // debe verse en pantalla, no descubrirse después en los conteos.
  console.log(`   base destino: ${base}${base === BASE_DEMO ? "  ⚠ DEMO" : ""}`);
  console.log(`   semilla:      ${semilla}`);
  // La fecha de referencia se anuncia SIEMPRE, y se dice si vino fijada o
  // heredada del dia en curso: una corrida sin fecha explicita no se puede
  // reproducir manana, y quien lea el registro tiene que saberlo.
  console.log(
    `   fecha ref.:   ${FECHA_REFERENCIA_ISO} (${ZONA_HORARIA})` +
      `${FECHA_EXPLICITA ? "" : "  ⚠ heredada del día en curso: NO reproducible"}`,
  );
  console.log(`   seed:         ${VERSION_SEED}
`);

  await limpiar();
  const sucursales = await crearSucursales();
  const sucursalIds = sucursales.map((s) => s.id);
  pesoPorSucursal = new Map(
    sucursales.map((s, i) => [s.id, SEDES[i].peso]),
  );

  await crearProductos();
  // orderBy id: los escenarios ocupan los primeros ids y /api/buscar los
  // devuelve primero cuando no hay término de búsqueda. Además, el orden debe
  // ser estable para que el PRNG consuma siempre en la misma secuencia.
  const productos = await prisma.producto.findMany({
    select: { id: true, sku: true, nombre: true, precio: true, costo: true },
    orderBy: { id: "asc" },
  });

  console.log(
    `🎬 Preparando escenarios de rotación (${N_DESBALANCE} traslado · ${N_REMATE} remate · ${N_ROTANTES} rotantes)...`,
  );
  const escenarios = construirEscenarios(productos, sucursalIds);
  console.log(
    `   ✔ ${escenarios.overrides.size} celdas fijadas · ${escenarios.plan.length} ventas planificadas`,
  );

  // Las ventas de fondo excluyen los productos de escenario: una venta aleatoria
  // en la sucursal "parada" de un candidato a traslado lo desclasificaría.
  const fondo = construirVentasFondo(
    sucursalIds,
    productos.slice(escenarios.idsEscenario),
  );
  const todasLasVentas = [...escenarios.plan, ...fondo];
  const ventasPorCelda = indexarPorCelda(todasLasVentas);

  const { celdas, dist } = planificarInventario(
    productos.map((p) => p.id),
    sucursalIds,
    escenarios.overrides,
  );

  await escribirInventario(celdas);
  await escribirVentas(escenarios.plan, "escenarios de rotación");
  await escribirVentas(fondo, "fondo, 180 días");
  const nMov = await escribirLedgerSeed(celdas, ventasPorCelda);
  await crearCompras(sucursalIds, productos);

  // ── Verificación final ──────────────────────────────────────────────────────
  const [nProd, nSuc, nInv, nVen, nOc] = await Promise.all([
    prisma.producto.count(),
    prisma.sucursal.count(),
    prisma.inventario.count(),
    prisma.venta.count(),
    prisma.ordenCompra.count(),
  ]);

  const segundos = ((Date.now() - t0) / 1000).toFixed(1);
  console.log("\n═══════════════════════════════════════════════");
  console.log("✅ SEED SINTÉTICO COMPLETADO");
  console.log("───────────────────────────────────────────────");
  console.log(`  Base:             ${base}`);
  console.log(`  Semilla:          ${semilla}`);
  console.log(`  Productos:        ${nProd}  (esperado ${N_PRODUCTOS})`);
  console.log(`  Sucursales:       ${nSuc}   (esperado ${N_SEDES})`);
  console.log(`  Inventario:       ${nInv}  filas (producto × sucursal)`);
  console.log(`  Ventas:           ${nVen}`);
  console.log(`  Movimientos:      ${nMov}  (apertura + ventas)`);
  console.log(`  Órdenes compra:   ${nOc}`);
  console.log("───────────────────────────────────────────────");
  console.log("  Distribución de stock (para low/out-of-stock):");
  console.log(`    · Agotado (0):     ${dist.agotado}`);
  console.log(`    · Bajo (1–5):      ${dist.bajo}`);
  console.log(`    · Normal (6–${STOCK_MAX}): ${dist.normal}`);
  console.log("───────────────────────────────────────────────");
  console.log("  Escenarios de rotación (días de cobertura):");
  console.log(`    · Candidatos a traslado: ${N_DESBALANCE}  (ids impares 1..${N_DESBALANCE * 2})`);
  console.log(`    · Candidatos a remate:   ${N_REMATE}  (ids pares 2..${N_REMATE * 2})`);
  console.log(`    · Productos rotantes:    ${N_ROTANTES}`);
  console.log(`    · Celdas ALTA (≤30 d):   ${escenarios.dist.alta}`);
  console.log(`    · Celdas MEDIA (≤90 d):  ${escenarios.dist.media}`);
  console.log(`    · Celdas BAJA/NULA:      ${escenarios.dist.bajaOnula}`);
  console.log(`  Tiempo total: ${segundos}s`);
  console.log("═══════════════════════════════════════════════");
  console.log("\n➡  Siguiente paso: npm run db:seed:comercial -- --semilla=" + semilla);
}

main()
  .catch((e) => {
    console.error("❌ Error en el seed sintético:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
