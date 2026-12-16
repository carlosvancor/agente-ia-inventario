import "dotenv/config";
import {
  PrismaClient,
  TipoCliente,
  OrigenVenta,
  TipoMovimiento,
  OrigenMovimiento,
} from "@prisma/client";
import { assertLocalDb as guardarBaseDelPiloto, BASE_DEMO } from "./db-guard";
import { crearRng, resolverSemilla, repartirPorCuotas, type Rng } from "./lib/prng";
import {
  resolverFechaReferencia,
  ZONA_HORARIA,
} from "./lib/fecha-referencia";
import { SEDES, validarPesos, hermanasDe } from "./lib/sedes";
import {
  PRODUCTOS_ESCENARIO,
  VENTANA_COMERCIAL_DIAS,
  COBERTURA_CLIENTE,
  PCT_SEDE_PREFERIDA,
  PCT_SEDE_HERMANA,
} from "./lib/catalogo";

// ─────────────────────────────────────────────────────────────────────────────
// SEED COMERCIAL (ADITIVO) — clientes con territorio, proveedores y la historia
// de ventas que hace creíble la demo.
//
// NO borra nada: no toca productos (15.000), sucursales (15) ni el inventario
// (225.000 filas). AÑADE clientes, proveedores, ventas y órdenes.
//
// Ejecutar:  npm run db:seed:comercial -- --semilla=20260903
//            (contra la demo hace falta además --confirmar-demo)
//
// ── Qué se corrigió aquí ─────────────────────────────────────────────────────
//
// 1. GEOGRAFÍA. La sucursal de cada venta salía de `pick(sucursales)`, uniforme
//    y sin ninguna relación con el cliente. El cliente mediano concentraba solo
//    el 33 % de sus compras en una sede y aparecía comprando en Bogotá, en
//    Buenaventura y en Pasto con la misma probabilidad. Ahora cada cliente tiene
//    sede habitual y sus compras la respetan.
//
// 2. REPARTO POR SEDE. Todas las sedes vendían casi lo mismo (6,0 %–7,3 %):
//    Bogotá Centro igual que Buenaventura. Ahora se reparte por los pesos
//    aprobados, y no por sorteo sino por CUOTAS EXACTAS.
//
// 3. COBERTURA. Solo 800 de 54.740 ventas (1,5 %) tenían cliente, así que
//    cualquier informe del CRM miraba el 1,5 % del negocio. Ahora es el 35 %.
//
// 4. FECHAS. Las ventas con cliente no fijaban `createdAt`, heredaban `now()` y
//    caían TODAS en el mismo día: el CRM no tenía historial. Ahora se reparten
//    en 180 días y salen del PRNG.
//
// 5. STOCK Y LEDGER. Las ventas se inventaban sin descontar stock ni dejar
//    asiento. Ahora cada venta descuenta de su celda y escribe su movimiento.
//
// ── La cadena del ledger ─────────────────────────────────────────────────────
//
// La invariante que se verifica es SUM(delta) == Inventario.cantidad por celda.
// La cadena "cantidadAntes de una fila == cantidadDespues de la anterior" se
// cumple ordenando por `id` (orden de inserción), no por `createdAt`: la fecha
// es la del hecho comercial y los dos seeds escriben en fases, así que las
// fechas se entrelazan aunque los saldos sean correctos.
// ─────────────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient();

const N_CLIENTES = 200;
const N_PROVEEDORES = 30;
const N_ORDENES_EXTRA = 50;
const BATCH_VENTAS = 5_000;
const BATCH_MOVIMIENTOS = 5_000;
const BATCH_STOCK = 1_000;

/** Cuántos productos distintos se prueban antes de renunciar a una venta. */
const INTENTOS_PRODUCTO = 8;

// ── Escenarios que alimentan el centro de alertas ────────────────────────────
//
// El dataset ya producía por su cuenta stock agotado, stock crítico, sobrestock
// y margen bajo: son consecuencia natural de 15.000 productos con rotaciones
// distintas. Pero otras cuatro reglas no tenían con qué dispararse — no había
// ninguna celda con reserva ni con cuarentena, y ningún cliente ni ninguna sede
// se había apagado.
//
// Lo que sigue construye esos cuatro casos a propósito, igual que el seed
// sintético construye a propósito los casos de traslado y de remate. Todo es
// determinista y NINGUNO cambia los totales aprobados: no se crea ni una venta
// de más, no se mueve una sola unidad entre sedes y los pesos comerciales
// siguen cuadrando por cuotas. Lo único que cambia son FECHAS y dos columnas de
// bloqueo que hasta ahora estaban siempre en cero.

/**
 * La sede cuya actividad comercial se apagó.
 *
 * Buenaventura es la de menor peso (4 %), así que es la que menos distorsiona
 * cualquier lectura agregada. Sus ventas comerciales se concentran en un tramo
 * pasado en lugar de repartirse por toda la ventana: factura con normalidad
 * hasta hace un mes y luego cae. No se le quita ni una venta; se cambia cuándo
 * ocurrieron.
 */
const SEDE_EN_CAIDA = "BUN-01";
/** Tramo, en días hacia atrás, donde se concentran las ventas de esa sede. */
const CAIDA_DESDE = 31;
const CAIDA_HASTA = 70;

/** Clientes que dejaron de comprar. Sus ventas se van al tramo antiguo. */
const N_CLIENTES_INACTIVOS = 12;
const INACTIVO_DESDE = 75;

/**
 * Celdas con unidades bloqueadas.
 *
 * Se crean tres grupos a propósito: reservas antiguas y cuarentenas antiguas
 * —que deben saltar— y un grupo reciente de cada una que NO debe saltar. Sin
 * ese grupo reciente, una regla que marcase todo lo bloqueado pasaría las
 * pruebas igual de bien que una que mira la antigüedad, que es lo que se quiere
 * comprobar.
 */
/**
 * Productos que solo se pueden reponer comprando.
 *
 * Sin ellos el Bloque 1C no tendria nada que ejercitar: en el dataset actual
 * casi siempre hay alguna sede con excedente, asi que Balanceo propone
 * traslados y NUNCA reposiciones. Una rama entera del ejecutor quedaria sin
 * probar contra datos reales.
 *
 * El escenario reproduce la situacion en la que comprar es la unica salida: el
 * producto existe en pocas sedes, todas venden y ninguna tiene excedente que
 * ceder sin quedarse por debajo de su propia cobertura.
 *
 * Ademas se les crea historial de compras, porque el esquema no relaciona
 * productos con proveedores y "el proveedor de este producto" solo puede
 * deducirse de quien se lo ha suministrado antes. Sin historial, la reposicion
 * se saltaria por falta de proveedor y tampoco se probaria nada.
 */
const N_PRODUCTOS_REPOSICION = 40;
/**
 * Dias de cobertura que se dejan a las sedes que no deben poder ceder.
 *
 * Es el mismo `diasCoberturaMinima` que usa Balanceo para decidir si una
 * sede puede ceder. Se repite aqui como constante propia y no se importa de
 * `src/`: los seeds viven en `scripts/` y no pueden importar del servicio sin
 * romper el `rootDir` de TypeScript, como ya paso con `cargar_data.ts`.
 */
const VENTANA_COBERTURA_MINIMA = 14;
/**
 * Ventana de demanda del escenario, en dias. La misma que usa el detector.
 *
 * Se ancla al inicio del dia natural igual que las fechas de las ventas, y NO a
 * `NOW()`. Con `NOW()` la ventana se desplaza unos minutos entre dos corridas y
 * la demanda medida cambia en los limites: dos regeneraciones con la misma
 * semilla daban stocks distintos y numeros de asientos distintos. La
 * reproducibilidad no admite relojes.
 */
const VENTANA_DEMANDA_ESCENARIO = 30;
/** En cuantas sedes existe cada uno de esos productos. */
const SEDES_POR_PRODUCTO_REPOSICION = 3;

const N_RESERVAS_ANTIGUAS = 40;
const N_RESERVAS_RECIENTES = 10;
const N_CUARENTENAS_ANTIGUAS = 25;
const N_CUARENTENAS_RECIENTES = 8;
/** Antigüedad en días de cada grupo. Los umbrales son 15 y 30 días. */
const DIAS_RESERVA_ANTIGUA = [25, 60] as const;
const DIAS_RESERVA_RECIENTE = [1, 8] as const;
const DIAS_CUARENTENA_ANTIGUA = [45, 110] as const;
const DIAS_CUARENTENA_RECIENTE = [2, 20] as const;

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

let rng: Rng;

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9]+/g, "");

/** Inicio del día natural: misma razón que en el seed sintético. */
/** Identifica la logica que genero el dataset. Cambia cuando cambia el seed. */
const VERSION_SEED = "comercial/v2-fecha-referencia";

const { ancla: ANCLA, iso: FECHA_REFERENCIA_ISO, explicita: FECHA_EXPLICITA } =
  resolverFechaReferencia();

const fechaAtras = (dias: number) =>
  new Date(ANCLA - rng.rndInt(0, dias - 1) * 86_400_000 - rng.rndInt(0, 86_399) * 1_000);

/** Fecha dentro de un tramo cerrado de días hacia atrás, extremos incluidos. */
const fechaEntre = (desde: number, hasta: number) =>
  new Date(
    ANCLA - rng.rndInt(desde, hasta) * 86_400_000 - rng.rndInt(0, 86_399) * 1_000,
  );

/**
 * Antes había aquí un guard propio que comprobaba SOLO el host. Era exactamente
 * el fallo que ya se había corregido en el seed sintético: `plataforma` también
 * está en localhost, así que una DATABASE_URL mal puesta lo habría pasado. Ahora
 * usa el guard compartido, que exige host, puerto y nombre de base, y reclama
 * `--confirmar-demo` para escribir en la base de demostración.
 */
function assertLocalDb(): string {
  try {
    return guardarBaseDelPiloto(process.env.DATABASE_URL, process.argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

// ── Nombres de negocios (clientes) ───────────────────────────────────────────
const GIROS = [
  "Ferretería",
  "Supermercado",
  "Distribuidora",
  "Comercial",
  "Abarrotes",
  "Almacén",
  "Bodega",
  "Mayorista",
];
const NOMBRES = [
  "Los Andes",
  "El Progreso",
  "San José",
  "La Económica",
  "Central",
  "El Tornillo",
  "La Bendición",
  "Don Pepe",
  "El Ahorro",
  "La Familia",
  "Santa Fe",
  "El Águila",
  "Nueva Era",
  "El Sol",
  "La Esperanza",
  "Río Verde",
  "La Colmena",
  "El Cafetal",
  "Los Nevados",
  "La Sabana",
];

type SedeDb = { id: number; codigo: string; indice: number; peso: number };

/**
 * Crea los 200 clientes, cada uno con sede habitual.
 *
 * La sede se sortea POR PESO, no de forma uniforme: así la población de clientes
 * se parece al tamaño comercial de cada plaza y las compras que genere después
 * ya salen aproximadamente repartidas.
 */
async function crearClientes(sedes: SedeDb[]) {
  console.log(`👥 Generando ${N_CLIENTES} clientes con sede habitual...`);
  const pesos = sedes.map((s) => s.peso);
  const data = [];
  for (let i = 0; i < N_CLIENTES; i++) {
    const nombre = `${rng.pick(GIROS)} ${rng.pick(NOMBRES)} ${rng.rndInt(1, 99)}`;
    const r = rng.rnd(0, 1);
    const tipo: TipoCliente =
      r < 0.4 ? "MAYORISTA" : r < 0.85 ? "MINORISTA" : "OTRO";
    const sede = rng.pickPonderado(sedes, pesos);
    data.push({
      nombre,
      // Móvil colombiano (3XX XXX XXXX). Antes era formato panameño, resto del
      // catálogo de sedes que se retiró.
      telefono: `3${rng.rndInt(0, 2)}${rng.rndInt(0, 9)} ${rng.rndInt(100, 999)} ${rng.rndInt(1000, 9999)}`,
      email: `contacto@${slug(nombre)}.com.co`,
      tipo,
      notas: `Cliente ${tipo.toLowerCase()} sintético`,
      sucursalPreferidaId: sede.id,
    });
  }
  await prisma.cliente.createMany({ data });
  console.log("   ✔ clientes creados, 100 % con sede habitual");
}

// ── Proveedores / marcas (simuladas) con categoría ───────────────────────────
const MARCA_RAIZ = [
  "Ferro", "Limpio", "Electro", "Casa", "Verde", "Auto", "Ofi", "Vita",
  "Bella", "Sport", "Baby", "Andina", "Global", "Pacífico", "Titan",
];
const MARCA_SUF = [
  "Max", "Plus", "Pro", "Total", "Corp", "Distribuciones", "Industrial",
  "Import", "Group", "SA",
];

async function crearProveedores() {
  console.log(`🏭 Generando ${N_PROVEEDORES} proveedores/marcas...`);
  const data = [];
  const usados = new Set<string>();
  let guard = 0;
  while (data.length < N_PROVEEDORES && guard++ < 1000) {
    const nombre = `${rng.pick(MARCA_RAIZ)}${rng.pick(MARCA_SUF)}`;
    if (usados.has(nombre)) continue;
    usados.add(nombre);
    const categoria = rng.pick(CATEGORIAS);
    data.push({
      nombre,
      contacto: `ventas@${slug(nombre)}.com.co`,
      tipo: categoria, // categoría del proveedor (para coherencia con productos)
      notas: `Marca simulada · categoría ${categoria}`,
    });
  }
  await prisma.proveedor.createMany({ data });
  console.log("   ✔ proveedores creados");
}

// ── Historia comercial ───────────────────────────────────────────────────────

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
  clienteId: number | null;
  sku: string;
  nombre: string;
  cantidad: number;
  precioUnitario: number;
  // Snapshot del costo vigente, igual que hace processVenta.
  costoUnitario: number;
  total: number;
  origen: OrigenVenta;
  createdAt: Date;
};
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

const claveCelda = (p: number, s: number) => `${p}:${s}`;

/**
 * Emite una venta contra una celda concreta, si hay stock.
 *
 * Devuelve `null` cuando la celda está agotada. El stock se lleva en memoria
 * (`stocks`) porque hacen falta `cantidadAntes` y `cantidadDespues` exactos para
 * el asiento, y consultarlos uno a uno serían decenas de miles de viajes a la
 * base.
 */
function emitirVenta(
  productos: ProdMin[],
  stocks: Map<string, number>,
  sucursalId: number,
  clienteId: number | null,
  maxUnidades: number,
  ventas: VentaPlan[],
  asientos: Asiento[],
  // Cuándo ocurrió la venta. Se recibe como función y no como fecha ya hecha
  // porque los escenarios de sede en caída y de cliente inactivo necesitan
  // sortear cada fecha dentro de su propio tramo.
  fecha: () => Date = () => fechaAtras(VENTANA_COMERCIAL_DIAS),
): boolean {
  for (let intento = 0; intento < INTENTOS_PRODUCTO; intento++) {
    const p = productos[rng.rndInt(0, productos.length - 1)];
    const clave = claveCelda(p.id, sucursalId);
    const disponible = stocks.get(clave) ?? 0;
    if (disponible <= 0) continue;

    const cantidad = Math.min(rng.rndInt(1, maxUnidades), disponible);
    const createdAt = fecha();

    ventas.push({
      productoId: p.id,
      sucursalId,
      clienteId,
      sku: p.sku,
      nombre: p.nombre,
      cantidad,
      precioUnitario: p.precio,
      costoUnitario: p.costo,
      total: rng.money(p.precio * cantidad),
      origen: rng.chance(0.3) ? OrigenVenta.POS : OrigenVenta.OPERATIVA,
      createdAt,
    });
    asientos.push({
      productoId: p.id,
      sucursalId,
      tipo: TipoMovimiento.VENTA,
      cantidadAntes: disponible,
      delta: -cantidad,
      cantidadDespues: disponible - cantidad,
      motivo: clienteId ? "venta a cliente (seed)" : "venta de mostrador (seed)",
      actor: "seed",
      origen: OrigenMovimiento.SEED,
      createdAt,
      // Stock fisico: cuenta para la reconciliacion de `cantidad`.
      campoAfectado: "cantidad",
    });
    stocks.set(clave, disponible - cantidad);
    return true;
  }
  return false;
}

/** Elige la sede de una compra según el comportamiento aprobado. */
function sedeDeLaCompra(sedes: SedeDb[], indicePreferida: number): SedeDb {
  const r = rng.rnd(0, 1);
  if (r < PCT_SEDE_PREFERIDA) return sedes[indicePreferida];

  if (r < PCT_SEDE_PREFERIDA + PCT_SEDE_HERMANA) {
    const hermanas = hermanasDe(indicePreferida);
    // Nueve de las quince sedes no tienen hermana. Para ellas "la sede cercana"
    // no existe, así que la compra se queda en la habitual: es lo coherente.
    if (hermanas.length) return sedes[rng.pick(hermanas)];
    return sedes[indicePreferida];
  }

  // Excepción nacional: cualquier sede, ponderada por tamaño.
  return rng.pickPonderado(sedes, sedes.map((s) => s.peso));
}

async function crearOrdenesExtra(sedes: SedeDb[]) {
  console.log(
    `🚚 Añadiendo ${N_ORDENES_EXTRA} órdenes de compra coherentes (marca ↔ categoría)...`,
  );
  const proveedores = await prisma.proveedor.findMany({
    where: { tipo: { in: CATEGORIAS } },
    select: { id: true, nombre: true, tipo: true },
    orderBy: { id: "asc" },
  });
  if (!proveedores.length) return;

  for (let i = 0; i < N_ORDENES_EXTRA; i++) {
    const prov = rng.pick(proveedores);
    const candidatos = await prisma.producto.findMany({
      where: { descripcion: prov.tipo ?? undefined },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 200,
    });
    if (!candidatos.length) continue;
    const nLineas = rng.rndInt(2, 6);
    let total = 0;
    const detalles = [];
    for (let l = 0; l < nLineas; l++) {
      const p = rng.pick(candidatos);
      const cantidad = rng.rndInt(10, 300);
      const costoUnitario = rng.money(rng.rnd(1, 400));
      total += cantidad * costoUnitario;
      detalles.push({ productoId: p.id, cantidad, costoUnitario });
    }
    // PENDIENTE: no mueven stock, así que no llevan asiento. Lo escribirá
    // `recibirOrdenCompra` el día que se reciban.
    await prisma.ordenCompra.create({
      data: {
        proveedorId: prov.id,
        sucursalId: rng.pickPonderado(sedes, sedes.map((s) => s.peso)).id,
        total: rng.money(total),
        detalles: { create: detalles },
      },
    });
  }
  console.log("   ✔ órdenes extra creadas");
}

/** Aplica los descuentos de stock acumulados, en lotes. */
async function aplicarStock(cambios: Map<string, number>) {
  console.log(`📉 Descontando stock en ${cambios.size} celdas...`);
  const entradas = [...cambios.entries()];
  for (let i = 0; i < entradas.length; i += BATCH_STOCK) {
    const lote = entradas.slice(i, i + BATCH_STOCK);
    // Un UPDATE por celda serían decenas de miles de viajes. Con un VALUES
    // unido por (sucursalId, productoId) son unas pocas decenas de sentencias.
    const valores = lote
      .map(([clave, restado]) => {
        const [p, s] = clave.split(":").map(Number);
        return `(${s},${p},${restado})`;
      })
      .join(",");
    await prisma.$executeRawUnsafe(
      `UPDATE "Inventario" i
         SET cantidad = i.cantidad - v.restado,
             version  = i.version + 1,
             "updatedAt" = NOW()
        FROM (VALUES ${valores}) AS v("sucursalId","productoId",restado)
       WHERE i."sucursalId" = v."sucursalId"
         AND i."productoId" = v."productoId"`,
    );
    process.stdout.write(
      `   ${Math.min(i + BATCH_STOCK, entradas.length)}/${entradas.length}\r`,
    );
  }
  console.log("\n   ✔ stock actualizado");
}

async function escribirVentas(plan: VentaPlan[]) {
  console.log(`🧾 Insertando ${plan.length} ventas...`);
  for (let i = 0; i < plan.length; i += BATCH_VENTAS) {
    await prisma.venta.createMany({ data: plan.slice(i, i + BATCH_VENTAS) });
    process.stdout.write(`   ${Math.min(i + BATCH_VENTAS, plan.length)}/${plan.length}\r`);
  }
  console.log("\n   ✔ ventas creadas");
}

async function escribirAsientos(asientos: Asiento[]) {
  console.log(`📒 Insertando ${asientos.length} asientos de ledger...`);
  for (let i = 0; i < asientos.length; i += BATCH_MOVIMIENTOS) {
    await prisma.movimientoInventario.createMany({
      data: asientos.slice(i, i + BATCH_MOVIMIENTOS),
    });
    process.stdout.write(`   ${Math.min(i + BATCH_MOVIMIENTOS, asientos.length)}/${asientos.length}\r`);
  }
  console.log("\n   ✔ asientos creados");
}

/**
 * Bloquea unidades en celdas concretas: reservas y cuarentena.
 *
 * ── Por qué la antigüedad no puede salir de `Inventario.updatedAt` ───────────
 *
 * Porque esa marca la toca cualquier venta de la misma celda. Una reserva de
 * hace dos meses parecería recién hecha en cuanto alguien vendiera otra unidad
 * del mismo producto en la misma sede. La antigüedad de un bloqueo solo puede
 * salir del ledger, del último asiento que tocó ese campo, y por eso aquí se
 * escriben ambas cosas: la columna y su asiento.
 *
 * ── Por qué se incrementa `version` ──────────────────────────────────────────
 *
 * Es el contrato del bloqueo optimista: toda escritura sobre una celda sube su
 * versión, también las que solo tocan `reservada` o `cuarentena`. Si el seed
 * dejara la versión quieta, estaría sembrando el estado que precisamente la
 * concurrencia debe detectar.
 *
 * Las cantidades respetan `reservada + cuarentena <= cantidad`, que es un CHECK
 * en la base: pasarse no daría un dato raro, daría un error de inserción.
 */
async function crearBloqueos(): Promise<{ reservas: number; cuarentenas: number }> {
  console.log("🔒 Sembrando reservas y cuarentenas (con su asiento en el ledger)...");

  // Solo celdas del catálogo comercial —fuera de los productos de escenario—
  // con holgura suficiente para bloquear sin dejar la celda sin disponible.
  const candidatas = await prisma.inventario.findMany({
    where: { productoId: { gt: PRODUCTOS_ESCENARIO }, cantidad: { gte: 40 } },
    select: { id: true, productoId: true, sucursalId: true, cantidad: true },
    orderBy: { id: "asc" },
  });

  const total =
    N_RESERVAS_ANTIGUAS + N_RESERVAS_RECIENTES +
    N_CUARENTENAS_ANTIGUAS + N_CUARENTENAS_RECIENTES;
  if (candidatas.length < total) {
    throw new Error(
      `Solo hay ${candidatas.length} celdas con holgura y hacen falta ${total} ` +
        `para sembrar los bloqueos.`,
    );
  }

  // Barajar y repartir sin repetir: una celda con reserva Y cuarentena a la vez
  // haría ambigua cualquier prueba sobre ella.
  const elegidas = rng.barajar(candidatas).slice(0, total);

  const grupos = [
    { n: N_RESERVAS_ANTIGUAS,    campo: "reservada"  as const, dias: DIAS_RESERVA_ANTIGUA,     tipo: TipoMovimiento.RESERVA,    motivo: "reserva de pedido pendiente (seed)" },
    { n: N_RESERVAS_RECIENTES,   campo: "reservada"  as const, dias: DIAS_RESERVA_RECIENTE,    tipo: TipoMovimiento.RESERVA,    motivo: "reserva de pedido reciente (seed)" },
    { n: N_CUARENTENAS_ANTIGUAS, campo: "cuarentena" as const, dias: DIAS_CUARENTENA_ANTIGUA,  tipo: TipoMovimiento.CUARENTENA, motivo: "mercancía retenida por revisión (seed)" },
    { n: N_CUARENTENAS_RECIENTES,campo: "cuarentena" as const, dias: DIAS_CUARENTENA_RECIENTE, tipo: TipoMovimiento.CUARENTENA, motivo: "mercancía retenida hace poco (seed)" },
  ];

  const asientos: Asiento[] = [];
  let cursor = 0;
  let reservas = 0;
  let cuarentenas = 0;

  for (const g of grupos) {
    for (let k = 0; k < g.n; k++) {
      const celda = elegidas[cursor++];
      // Como mucho un cuarto de la celda: bloquear casi todo convertiría el
      // caso en un quiebre de stock y saltaría por la regla equivocada.
      const unidades = Math.max(1, Math.min(rng.rndInt(3, 15), Math.floor(celda.cantidad / 4)));
      const createdAt = fechaEntre(g.dias[0], g.dias[1]);

      await prisma.inventario.update({
        where: { id: celda.id },
        data: {
          [g.campo]: unidades,
          version: { increment: 1 },
        },
      });

      asientos.push({
        productoId: celda.productoId,
        sucursalId: celda.sucursalId,
        tipo: g.tipo,
        // `antes` y `después` se refieren al CAMPO que mueve el asiento, no al
        // stock físico. Bloquear no saca la unidad del almacén, la aparta: la
        // celda pasa de 0 unidades apartadas a `unidades`, y `cantidad` no se
        // toca. Así se mantiene la invariante por campo del Bloque 1A:
        //   SUM(delta WHERE campoAfectado = 'reservada') == Inventario.reservada
        cantidadAntes: 0,
        delta: unidades,
        cantidadDespues: unidades,
        motivo: g.motivo,
        actor: "seed",
        origen: OrigenMovimiento.SEED,
        createdAt,
        campoAfectado: g.campo,
      });

      if (g.campo === "reservada") reservas++;
      else cuarentenas++;
    }
  }

  await prisma.movimientoInventario.createMany({ data: asientos });
  console.log(`   ✔ ${reservas} reservas y ${cuarentenas} cuarentenas sembradas`);
  return { reservas, cuarentenas };
}

/**
 * Deja un grupo de productos en situacion de "solo se puede comprar".
 *
 * ── Como se consigue que ninguna sede pueda ceder ───────────────────────────
 *
 * Balanceo solo acepta como origen a una sede que, tras ceder, conserve
 * `diasCoberturaMinima` de cobertura. Basta entonces con que todas las sedes
 * donde existe el producto tengan justo lo que necesitan para esos dias: hay
 * demanda en todas, ninguna tiene sobrante, y la unica salida es comprar.
 *
 * ── Por que se borra el stock de las demas sedes ────────────────────────────
 *
 * Porque el seed sintetico reparte cada producto por muchas sedes. Si quedara
 * una sola con existencias sin demanda, seria origen valido y volveria a salir
 * un traslado. Las celdas sobrantes se ponen a cero: el producto simplemente no
 * se maneja en esas sedes.
 *
 * ── Que NO cambia ───────────────────────────────────────────────────────────
 *
 * Ni una venta. Solo se reescriben cantidades de inventario y se anaden ordenes
 * de compra, asi que los totales aprobados de ventas, la cobertura de clientes
 * y los pesos por sede quedan intactos.
 */
async function crearEscenarioReposicion(sedes: SedeDb[]) {
  console.log(
    `🛒 Preparando ${N_PRODUCTOS_REPOSICION} productos que solo se pueden reponer comprando...`,
  );

  // Se eligen entre los productos con ventas recientes: sin demanda no habria
  // alerta, y sin alerta no habria recomendacion que ejecutar.
  const desdeVentana = new Date(ANCLA - VENTANA_DEMANDA_ESCENARIO * 86_400_000);

  const conDemanda = await prisma.$queryRaw<{ productoId: number }[]>`
    SELECT v."productoId"
    FROM "Venta" v
    WHERE v."productoId" > ${PRODUCTOS_ESCENARIO}
      AND v."createdAt" >= ${desdeVentana}
    GROUP BY v."productoId"
    HAVING SUM(v.cantidad) >= 40
    ORDER BY v."productoId"
  `;
  if (conDemanda.length < N_PRODUCTOS_REPOSICION) {
    throw new Error(
      `Solo hay ${conDemanda.length} productos con demanda suficiente y hacen falta ` +
        `${N_PRODUCTOS_REPOSICION} para el escenario de reposicion.`,
    );
  }

  const elegidos = rng
    .barajar(conDemanda.map((x) => x.productoId))
    .slice(0, N_PRODUCTOS_REPOSICION)
    .sort((a, b) => a - b);

  const proveedores = await prisma.proveedor.findMany({
    select: { id: true },
    orderBy: { id: "asc" },
  });
  if (!proveedores.length) throw new Error("No hay proveedores para el escenario de reposicion.");

  // Cada cambio de `cantidad` lleva su asiento. Sin el, la reconciliacion del
  // ledger --SUM(delta) por celda contra Inventario.cantidad-- se rompe, y esa
  // invariante es la que hace creible todo lo demas.
  const asientos: Asiento[] = [];
  let celdasVaciadas = 0;
  let celdasAjustadas = 0;
  let sedesAfectadas = 0;

  const ajustar = async (
    productoId: number,
    sucursalId: number,
    nueva: number,
    motivo: string,
  ) => {
    const celda = await prisma.inventario.findUnique({
      where: { sucursalId_productoId: { sucursalId, productoId } },
      select: { id: true, cantidad: true, reservada: true, cuarentena: true },
    });
    if (!celda) return false;

    // No se puede bajar de lo que ya está comprometido: la base lo impide con
    // `Inventario_comprometido_cabe_en_cantidad`, y con razón. Algunas de estas
    // celdas acaban de recibir reservas o cuarentenas de `crearBloqueos`.
    //
    // Dejarla en ese suelo sirve igual para el escenario: `disponible` queda en
    // cero, así que la sede sigue sin poder ceder nada.
    const suelo = celda.reservada + celda.cuarentena;
    const real = Math.max(nueva, suelo);
    if (celda.cantidad === real) return false;

    await prisma.inventario.update({
      where: { id: celda.id },
      data: { cantidad: real, version: { increment: 1 } },
    });
    asientos.push({
      productoId,
      sucursalId,
      tipo: TipoMovimiento.AJUSTE,
      cantidadAntes: celda.cantidad,
      delta: real - celda.cantidad,
      cantidadDespues: real,
      motivo,
      actor: "seed",
      origen: OrigenMovimiento.SEED,
      createdAt: fechaEntre(20, 40),
      campoAfectado: "cantidad",
    });
    return true;
  };

  for (const productoId of elegidos) {
    // Las sedes donde seguira existiendo. Deterministas: se barajan con el PRNG.
    const activas = rng
      .barajar(sedes.map((x) => x.id))
      .slice(0, SEDES_POR_PRODUCTO_REPOSICION);
    // La primera es la que se queda corta y disparara la alerta; las demas se
    // quedan justo en el minimo, con demanda, para que ninguna pueda ceder.
    const [afectada, ...alLimite] = activas;

    const demanda = await prisma.$queryRaw<{ sucursalId: number; unidades: number }[]>`
      SELECT "sucursalId", SUM(cantidad)::int AS unidades
      FROM "Venta"
      WHERE "productoId" = ${productoId}
        AND "createdAt" >= ${desdeVentana}
      GROUP BY "sucursalId"
    `;
    const diariaDe = (sucursalId: number) =>
      (demanda.find((d) => d.sucursalId === sucursalId)?.unidades ?? 0) /
      VENTANA_DEMANDA_ESCENARIO;

    for (const sede of sedes) {
      if (!activas.includes(sede.id)) {
        // El producto no se maneja en esta sede. Si quedara alguna con
        // existencias y sin demanda seria origen valido y volveria a salir un
        // traslado en vez de una reposicion.
        if (await ajustar(productoId, sede.id, 0, "escenario solo-compra: sede sin surtido (seed)")) {
          celdasVaciadas++;
        }
        continue;
      }

      const diaria = diariaDe(sede.id);
      if (sede.id === afectada) {
        // Muy por debajo del minimo: tres dias de cobertura.
        const corta = Math.max(1, Math.floor(diaria * 3));
        if (await ajustar(productoId, sede.id, corta, "escenario solo-compra: sede en quiebre (seed)")) {
          sedesAfectadas++;
        }
        continue;
      }

      // Justo lo necesario para la cobertura minima: con esto la sede esta sana
      // pero no le sobra ni una unidad que ceder.
      const justo = Math.max(1, Math.floor(diaria * VENTANA_COBERTURA_MINIMA));
      if (await ajustar(productoId, sede.id, justo, "escenario solo-compra: sede sin excedente (seed)")) {
        celdasAjustadas++;
      }
    }
    void alLimite;
  }

  if (asientos.length) {
    await prisma.movimientoInventario.createMany({ data: asientos });
  }

  // ── Historial de compras, para que exista un proveedor deducible ──────────
  //
  // Una orden RECIBIDA por producto: basta para que `proveedorDelProducto`
  // encuentre a quien lo suministra y con que costo. Se marcan RECIBIDA y no
  // PENDIENTE para que no se confundan con las ordenes que emitira el Bloque
  // 1C, que son justo las que hay que contar despues.
  let ordenes = 0;
  for (const productoId of elegidos) {
    const producto = await prisma.producto.findUniqueOrThrow({
      where: { id: productoId },
      select: { costo: true },
    });
    const prov = rng.pick(proveedores);
    const sede = rng.pick(sedes);
    const cantidad = rng.rndInt(50, 300);
    const costoUnitario = rng.money(producto.costo * rng.rnd(0.9, 1.05));
    await prisma.ordenCompra.create({
      data: {
        proveedorId: prov.id,
        sucursalId: sede.id,
        estado: "RECIBIDA",
        recibidaEn: fechaEntre(40, 120),
        total: rng.money(cantidad * costoUnitario),
        createdAt: fechaEntre(120, 170),
        detalles: { create: [{ productoId, cantidad, costoUnitario }] },
      },
    });
    ordenes++;
  }

  console.log(
    `   ✔ ${elegidos.length} productos · ${sedesAfectadas} sedes en quiebre · ` +
      `${celdasAjustadas} al mínimo · ${celdasVaciadas} vaciadas · ` +
      `${ordenes} órdenes de historial · ${asientos.length} asientos`,
  );
  return { productos: elegidos.length, ordenes };
}

async function main() {
  const base = assertLocalDb();
  validarPesos();

  const semilla = resolverSemilla();
  rng = crearRng(semilla);

  const t0 = Date.now();
  console.log("🚀 SEED COMERCIAL (aditivo) — inicio");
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

  // orderBy id asc en TODO lo que alimenta al PRNG: sin orden estable, Postgres
  // puede devolver las filas en otro orden y la misma semilla daría otra base.
  const sucursalesDb = await prisma.sucursal.findMany({
    select: { id: true, codigo: true },
    orderBy: { id: "asc" },
  });
  const sedes: SedeDb[] = sucursalesDb.map((s) => {
    const i = SEDES.findIndex((x) => x.codigo === s.codigo);
    if (i < 0) {
      throw new Error(
        `La sucursal "${s.codigo}" no está en el catálogo de scripts/lib/sedes.ts. ` +
          `¿Se sembró con otro seed?`,
      );
    }
    return { id: s.id, codigo: s.codigo, indice: i, peso: SEDES[i].peso };
  });
  if (sedes.length !== SEDES.length) {
    throw new Error(
      `Hay ${sedes.length} sucursales en la base y ${SEDES.length} en el catálogo. ` +
        `Corre antes: npm run db:seed:sintetico`,
    );
  }

  await crearClientes(sedes);
  await crearProveedores();

  const clientes = await prisma.cliente.findMany({
    select: { id: true, tipo: true, sucursalPreferidaId: true },
    orderBy: { id: "asc" },
  });

  // Productos fuera de los escenarios de rotación.
  const productos = await prisma.producto.findMany({
    where: { id: { gt: PRODUCTOS_ESCENARIO } },
    select: { id: true, sku: true, nombre: true, precio: true, costo: true },
    orderBy: { id: "asc" },
  });
  console.log(`   catálogo disponible para ventas comerciales: ${productos.length} productos`);

  // Stock actual de esas celdas, en memoria: hace falta para no vender de más y
  // para que cada asiento lleve el saldo exacto.
  console.log("📥 Leyendo stock de las celdas afectadas...");
  const inventario = await prisma.inventario.findMany({
    where: { productoId: { gt: PRODUCTOS_ESCENARIO } },
    select: { productoId: true, sucursalId: true, cantidad: true },
  });
  const stocks = new Map<string, number>();
  for (const i of inventario) {
    stocks.set(claveCelda(i.productoId, i.sucursalId), i.cantidad);
  }
  const stockInicial = new Map(stocks);
  console.log(`   ✔ ${stocks.size} celdas cargadas`);

  // ── Cuántas ventas hacen falta ────────────────────────────────────────────
  //
  // Las ventas que ya existen (las del seed sintético) no siguen los pesos: son
  // un fixture de rotación. Para que el TOTAL sí los siga, se calcula un total
  // objetivo T tal que ninguna sede tenga ya más ventas de las que le tocan.
  const yaPorSede = await prisma.venta.groupBy({
    by: ["sucursalId"],
    _count: { _all: true },
  });
  const previas = new Map(yaPorSede.map((r) => [r.sucursalId, r._count._all]));
  const S = sedes.map((s) => previas.get(s.id) ?? 0);
  const w = sedes.map((s) => s.peso / 100);

  // El total mínimo viable: por debajo de esto alguna sede ya tendría más
  // ventas de las que le corresponden y su cuota saldría negativa.
  const T_MIN = Math.ceil(
    Math.max(...S.map((s, i) => s / (w[i] * (1 - COBERTURA_CLIENTE)))),
  );

  console.log(
    `🎯 Ventas previas ${S.reduce((a, b) => a + b, 0)} · total mínimo viable ${T_MIN}`,
  );

  // ── Ventas con cliente ────────────────────────────────────────────────────
  //
  // El reparto entre clientes es de cola larga: unos pocos mayoristas compran
  // muchas veces y la mayoría compra poco. Un reparto uniforme daría 200
  // clientes clonados.
  const pesoCliente = clientes.map((c) => {
    const base = Math.pow(rng.rnd(1, 4), 2.2);
    return c.tipo === "MAYORISTA" ? base * 3 : c.tipo === "MINORISTA" ? base : base * 0.6;
  });

  // ── Quién compra tarde y qué sede se apaga ────────────────────────────────
  //
  // La cohorte de inactivos se elige barajando los ids: un corte por posición
  // (los últimos doce) los concentraría en las altas más recientes y en el tipo
  // de cliente que toque en esa franja.
  const inactivos = new Set(
    rng.barajar(clientes.map((c) => c.id)).slice(0, N_CLIENTES_INACTIVOS),
  );
  const sedeEnCaida = sedes.find((s) => s.codigo === SEDE_EN_CAIDA);
  if (!sedeEnCaida) {
    throw new Error(`La sede ${SEDE_EN_CAIDA} no está en la base. ¿Se sembró con otro catálogo?`);
  }

  /**
   * Cuándo ocurre una venta.
   *
   * Un cliente inactivo lo es en TODAS sus compras, también las que hace en la
   * sede en caída: si una sola de ellas cayera en el tramo reciente dejaría de
   * estar inactivo, y el tramo de la caída (31–70 días) está justo dentro del
   * umbral de los 60. Por eso la condición del cliente se mira primero.
   */
  const fechaDeVenta = (sucursalId: number, clienteId: number | null) => {
    if (clienteId !== null && inactivos.has(clienteId)) {
      return () => fechaEntre(INACTIVO_DESDE, VENTANA_COMERCIAL_DIAS - 1);
    }
    if (sucursalId === sedeEnCaida.id) {
      return () => fechaEntre(CAIDA_DESDE, CAIDA_HASTA);
    }
    return () => fechaAtras(VENTANA_COMERCIAL_DIAS);
  };

  const ventas: VentaPlan[] = [];
  const asientos: Asiento[] = [];
  const porSedeCliente = new Array(sedes.length).fill(0);
  const indicePorSedeId = new Map(sedes.map((s, i) => [s.id, i]));
  let fallidas = 0;

  /** Genera `cuantas` compras más, repartidas entre los clientes por su peso. */
  const generarVentasConCliente = (cuantas: number) => {
    const reparto = repartirPorCuotas(cuantas, pesoCliente);
    for (let c = 0; c < clientes.length; c++) {
      const cliente = clientes[c];
      const idx = indicePorSedeId.get(cliente.sucursalPreferidaId ?? -1);
      if (idx === undefined) continue;
      const maxUnidades = cliente.tipo === "MAYORISTA" ? 40 : 10;

      for (let k = 0; k < reparto[c]; k++) {
        const sede = sedeDeLaCompra(sedes, idx);
        const ok = emitirVenta(
          productos, stocks, sede.id, cliente.id, maxUnidades, ventas, asientos,
          fechaDeVenta(sede.id, cliente.id),
        );
        if (ok) porSedeCliente[indicePorSedeId.get(sede.id)!]++;
        else fallidas++;
      }
    }
  };

  // ── Punto fijo entre cobertura y total ────────────────────────────────────
  //
  // Hay una circularidad: el total T depende de cuántas ventas con cliente haya
  // (porque ninguna sede puede pasarse de su cuota), y las ventas con cliente
  // dependen de T (son el 35 % de él).
  //
  // Resolverlo de una pasada no funciona. En el primer ensayo salió una
  // cobertura del 26,9 %: se fijaron las ventas con cliente sobre el total
  // mínimo, y después el total creció hasta 125.100 porque las ventas ya
  // existentes no siguen los pesos. El 35 % de un número se quedó en el 27 % de
  // otro mayor.
  //
  // Se itera hasta el punto fijo. Converge porque cada vuelta añade menos de lo
  // que sube el objetivo, y en la práctica bastan tres o cuatro.
  console.log("🛒 Generando ventas con cliente (75 % en su sede habitual)...");
  let T = T_MIN;
  for (let vuelta = 1; vuelta <= 8; vuelta++) {
    T = Math.max(
      T_MIN,
      Math.ceil(Math.max(...sedes.map((_, i) => (S[i] + porSedeCliente[i]) / w[i]))),
    );
    const objetivo = Math.round(COBERTURA_CLIENTE * T);
    const faltan = objetivo - ventas.length;
    if (faltan <= 0) break;
    console.log(`   vuelta ${vuelta}: total ${T} · objetivo con cliente ${objetivo} · faltan ${faltan}`);
    generarVentasConCliente(faltan);
  }
  const conCliente = ventas.length;
  console.log(
    `   ✔ ${conCliente} ventas con cliente (${fallidas} descartadas por falta de stock)`,
  );

  // ── Ventas de mostrador, por cuotas exactas ───────────────────────────────
  //
  // Aquí es donde el reparto por sede se clava. Un sorteo ponderado converge a
  // los pesos pero no los alcanza; con un margen de ±1,5 puntos eso no basta.
  T = Math.max(
    T,
    Math.ceil(Math.max(...sedes.map((_, i) => (S[i] + porSedeCliente[i]) / w[i]))),
  );
  const objetivoPorSede = repartirPorCuotas(T, sedes.map((s) => s.peso));
  const relleno = objetivoPorSede.map((obj, i) =>
    Math.max(0, obj - S[i] - porSedeCliente[i]),
  );

  console.log(
    `🏪 Generando ${relleno.reduce((a, b) => a + b, 0)} ventas de mostrador para cuadrar los pesos...`,
  );
  for (let i = 0; i < sedes.length; i++) {
    for (let k = 0; k < relleno[i]; k++) {
      const ok = emitirVenta(
        productos, stocks, sedes[i].id, null, 10, ventas, asientos,
        fechaDeVenta(sedes[i].id, null),
      );
      if (!ok) fallidas++;
    }
  }
  console.log(`   ✔ ${ventas.length} ventas en total (${fallidas} descartadas)`);

  // ── Escritura ─────────────────────────────────────────────────────────────
  const cambios = new Map<string, number>();
  for (const [clave, antes] of stockInicial) {
    const ahora = stocks.get(clave) ?? antes;
    if (ahora !== antes) cambios.set(clave, antes - ahora);
  }

  await escribirVentas(ventas);
  await aplicarStock(cambios);
  await escribirAsientos(asientos);
  await crearOrdenesExtra(sedes);
  const bloqueos = await crearBloqueos();
  const reposicion = await crearEscenarioReposicion(sedes);

  // ── Resumen ───────────────────────────────────────────────────────────────
  const [nClientes, nProveedores, nVentas, nOrdenes, nProductos, nSucursales, nInventario, nMov] =
    await Promise.all([
      prisma.cliente.count(),
      prisma.proveedor.count(),
      prisma.venta.count(),
      prisma.ordenCompra.count(),
      prisma.producto.count(),
      prisma.sucursal.count(),
      prisma.inventario.count(),
      prisma.movimientoInventario.count(),
    ]);
  const conClienteTotal = await prisma.venta.count({
    where: { clienteId: { not: null } },
  });

  // ── Auto-comprobación: el seed no puede terminar en un estado equivocado ──
  //
  // Esta comprobación existe por un incidente concreto. El seed terminó con
  // éxito sobre la base de demo dejando 400 clientes en vez de 200: la limpieza
  // no borraba los antiguos y este script crea 200 SIEMPRE. La mitad quedó sin
  // territorio y sin una sola venta, y no se supo hasta medir a mano.
  //
  // El ensayo no lo detectó porque cada ciclo recreaba la base vacía. Un fallo
  // ruidoso aquí lo habría parado antes de tocar nada importante.
  const [sinSede, sinVentas] = await Promise.all([
    prisma.cliente.count({ where: { sucursalPreferidaId: null } }),
    prisma.cliente.count({ where: { ventas: { none: {} } } }),
  ]);
  const problemas: string[] = [];
  if (nClientes !== N_CLIENTES) {
    problemas.push(
      `hay ${nClientes} clientes y deberían ser ${N_CLIENTES}` +
        (nClientes > N_CLIENTES
          ? " — parece que la limpieza no borró los anteriores"
          : ""),
    );
  }
  if (sinSede > 0) problemas.push(`${sinSede} clientes sin sucursal preferida`);
  if (sinVentas > 0) problemas.push(`${sinVentas} clientes sin ninguna venta`);

  // ── Los escenarios de alerta tienen que haber salido de verdad ────────────
  //
  // Estas cuatro comprobaciones existen porque los tres primeros casos son
  // frágiles por naturaleza: dependen de tramos de fechas, y un cambio de
  // umbral o de ventana puede dejarlos justo del otro lado sin que nada falle.
  // Un dataset que dice tener una sede en caída y no la tiene es peor que uno
  // que no la tiene y lo dice.
  const [inactivosReales, reservasViejas, cuarentenasViejas] = await Promise.all([
    prisma.$queryRaw<{ n: number }[]>`
      WITH ult AS (
        SELECT "clienteId", MAX("createdAt") AS u FROM "Venta"
        WHERE "clienteId" IS NOT NULL GROUP BY 1
      )
      SELECT COUNT(*)::int AS n FROM ult WHERE u < NOW() - INTERVAL '60 days'`,
    prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(DISTINCT ("productoId", "sucursalId"))::int AS n
      FROM "MovimientoInventario"
      WHERE "campoAfectado" = 'reservada'
        AND "createdAt" < NOW() - INTERVAL '15 days'`,
    prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(DISTINCT ("productoId", "sucursalId"))::int AS n
      FROM "MovimientoInventario"
      WHERE "campoAfectado" = 'cuarentena'
        AND "createdAt" < NOW() - INTERVAL '30 days'`,
  ]);
  const caida = await prisma.$queryRaw<{ act: number; prev: number }[]>`
    SELECT COALESCE(SUM(total) FILTER (
             WHERE "createdAt" >= NOW() - INTERVAL '30 days'), 0)::float8 AS act,
           COALESCE(SUM(total) FILTER (
             WHERE "createdAt" >= NOW() - INTERVAL '60 days'
               AND "createdAt" <  NOW() - INTERVAL '30 days'), 0)::float8 AS prev
    FROM "Venta" WHERE "sucursalId" = ${sedeEnCaida.id}`;

  const nInactivos = inactivosReales[0]?.n ?? 0;
  const nReservasViejas = reservasViejas[0]?.n ?? 0;
  const nCuarentenasViejas = cuarentenasViejas[0]?.n ?? 0;
  const { act, prev } = caida[0] ?? { act: 0, prev: 0 };
  const pctCaida = prev > 0 ? (prev - act) / prev : 0;

  if (nInactivos < N_CLIENTES_INACTIVOS) {
    problemas.push(
      `se esperaban al menos ${N_CLIENTES_INACTIVOS} clientes inactivos y hay ${nInactivos}`,
    );
  }
  if (nReservasViejas < N_RESERVAS_ANTIGUAS) {
    problemas.push(`hay ${nReservasViejas} reservas antiguas y deberían ser ${N_RESERVAS_ANTIGUAS}`);
  }
  if (nCuarentenasViejas < N_CUARENTENAS_ANTIGUAS) {
    problemas.push(
      `hay ${nCuarentenasViejas} cuarentenas prolongadas y deberían ser ${N_CUARENTENAS_ANTIGUAS}`,
    );
  }
  if (pctCaida < 0.4) {
    problemas.push(
      `${SEDE_EN_CAIDA} no llega a una caída del 40 %: se quedó en ` +
        `${(pctCaida * 100).toFixed(1)} %. Revisa el tramo CAIDA_DESDE/CAIDA_HASTA.`,
    );
  }
  if (problemas.length) {
    throw new Error(
      `El seed comercial terminó en un estado incorrecto:\n` +
        problemas.map((p) => `  · ${p}`).join("\n") +
        `\nNo se da por bueno. Revisa la limpieza antes de repetir.`,
    );
  }

  const seg = ((Date.now() - t0) / 1000).toFixed(1);
  console.log("\n═══════════════════════════════════════════════");
  console.log("✅ ENRIQUECIMIENTO COMERCIAL COMPLETADO");
  console.log("───────────────────────────────────────────────");
  console.log(`  Base:          ${base}`);
  console.log(`  Semilla:       ${semilla}`);
  console.log(`  Clientes:      ${nClientes}`);
  console.log(`  Proveedores:   ${nProveedores}`);
  console.log(`  Ventas:        ${nVentas}`);
  console.log(`  · con cliente: ${conClienteTotal}  (${((100 * conClienteTotal) / nVentas).toFixed(1)} %)`);
  console.log(`  Movimientos:   ${nMov}`);
  console.log(`  Órdenes:       ${nOrdenes}`);
  console.log("  ── escenarios de alerta ──");
  console.log(`  Reservas:      ${bloqueos.reservas}  (${nReservasViejas} por encima de 15 días)`);
  console.log(`  Cuarentenas:   ${bloqueos.cuarentenas}  (${nCuarentenasViejas} por encima de 30 días)`);
  console.log(`  Inactivos:     ${nInactivos} clientes sin comprar hace más de 60 días`);
  console.log(`  Sede en caída: ${SEDE_EN_CAIDA} · ${(pctCaida * 100).toFixed(1)} % menos que el mes anterior`);
  console.log(`  Solo-compra:   ${reposicion.productos} productos sin sede que pueda ceder (${reposicion.ordenes} órdenes de historial)`);
  console.log(
    `  (intactos) Productos ${nProductos} · Sucursales ${nSucursales} · Inventario ${nInventario}`,
  );
  console.log(`  Tiempo: ${seg}s`);
  console.log("═══════════════════════════════════════════════");
  // A propósito NO se imprime ninguna fila de ejemplo: la versión anterior
  // mostraba una orden con SKUs, nombres y precios, y los datos de negocio no
  // tienen por qué acabar en la consola ni en un registro.
}

main()
  .catch((e) => {
    console.error("❌ Error en el seed comercial:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
