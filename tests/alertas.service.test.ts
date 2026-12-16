import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  generarAlertasStock,
  generarAlertasVentas,
  generarAlertasMargen,
  generarAlertasClientes,
  generarAlertasReservas,
  generarAlertasCuarentena,
  detectarTodas,
  guardarAlertas,
  listarAlertas,
  listarAlertasConTotal,
  actualizarEstadoAlerta,
} from "../src/services/alertas.service";
import { UMBRALES } from "../src/services/lib/alertas.config";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";
import { conTenant } from "../src/tenancy/contexto";
import { ORG_B } from "./setup";

// Integración contra la BD real, por la misma razón que el resto de servicios:
// aquí lo que hay que verificar es SQL. Los ocho detectores son consultas
// agregadas con ventanas de fechas, `FILTER`, `HAVING` y un JOIN contra el
// ledger; un mock de Prisma comprobaría que se llama a `$queryRaw`, que es justo
// lo único que no puede fallar.
//
// El fixture es pequeño y explícito: cada producto existe para disparar una
// regla concreta, de modo que un fallo señale a la regla y no al montaje.

const DIA = 86_400_000;
const haceDias = (d: number) => new Date(Date.now() - d * DIA);

let sedeA: number; // la sede con problemas de stock
let sedeB: number; // la sede con excedente, para que haya de dónde trasladar
let sedeCaida: number; // la sede que factura mucho menos que el mes pasado

let pAgotado: number;
let pCritico: number;
let pExcesivo: number;
let pMargen: number;
let pBloqueado: number;
let pCuarentena: number;
let pFondo: number; // producto de apoyo para ventas de cliente y de tendencia

let clienteInactivo: number;
let clienteActivo: number;

async function limpiar() {
  await prisma.recomendacion.deleteMany();
  await prisma.alerta.deleteMany();
  // Traslado antes que Producto y Sucursal: sus FK son RESTRICT a proposito.
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.cliente.deleteMany();
  await prisma.sucursal.deleteMany();
}

/** Producto con precio y costo explícitos: el margen es parte del fixture. */
async function crearProducto(sku: string, precio: number, costo: number) {
  const p = await prisma.producto.create({
    data: { sku, nombre: `Producto ${sku}`, precio, costo },
  });
  return p.id;
}

async function celda(
  productoId: number,
  sucursalId: number,
  cantidad: number,
  extra: { reservada?: number; cuarentena?: number } = {},
) {
  await prisma.inventario.create({
    data: { productoId, sucursalId, cantidad, ...extra },
  });
}

/** `n` ventas de `unidades` cada una, fechadas hace `dias`. */
async function vender(
  productoId: number,
  sucursalId: number,
  n: number,
  unidades: number,
  dias: number,
  opts: { clienteId?: number } = {},
) {
  const p = await prisma.producto.findUniqueOrThrow({ where: { id: productoId } });
  await prisma.venta.createMany({
    data: Array.from({ length: n }, () => ({
      productoId,
      sucursalId,
      clienteId: opts.clienteId ?? null,
      sku: p.sku,
      nombre: p.nombre,
      cantidad: unidades,
      precioUnitario: p.precio,
      costoUnitario: p.costo,
      total: p.precio * unidades,
      createdAt: haceDias(dias),
    })),
  });
}

/** Asiento de ledger que marca CUÁNDO se bloquearon unas unidades. */
async function asientoBloqueo(
  productoId: number,
  sucursalId: number,
  campo: "reservada" | "cuarentena",
  dias: number,
) {
  await prisma.movimientoInventario.create({
    data: {
      productoId,
      sucursalId,
      tipo: campo === "reservada" ? "RESERVA" : "CUARENTENA",
      // Antes y después describen el campo bloqueado, no el stock físico.
      cantidadAntes: 0,
      delta: campo === "reservada" ? 5 : 4,
      cantidadDespues: campo === "reservada" ? 5 : 4,
      motivo: "fixture",
      actor: "test",
      origen: "SEED",
      campoAfectado: campo,
      createdAt: haceDias(dias),
    },
  });
}

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();

  const a = await prisma.sucursal.create({ data: { codigo: "ALE-A", nombre: "Sede A" } });
  const b = await prisma.sucursal.create({ data: { codigo: "ALE-B", nombre: "Sede B" } });
  const c = await prisma.sucursal.create({ data: { codigo: "ALE-C", nombre: "Sede C" } });
  sedeA = a.id;
  sedeB = b.id;
  sedeCaida = c.id;

  // Márgenes holgados salvo donde se quiere probar lo contrario.
  pAgotado = await crearProducto("ALE-AGOT", 10_000, 6_000);
  pCritico = await crearProducto("ALE-CRIT", 10_000, 6_000);
  pExcesivo = await crearProducto("ALE-EXC", 2_000, 1_000);
  pMargen = await crearProducto("ALE-MARG", 10_000, 9_500);
  pBloqueado = await crearProducto("ALE-RESV", 50_000, 30_000);
  pCuarentena = await crearProducto("ALE-CUAR", 80_000, 50_000);
  pFondo = await crearProducto("ALE-FOND", 10_000, 6_000);

  // ── Stock ────────────────────────────────────────────────────────────────
  await celda(pAgotado, sedeA, 0);
  await celda(pAgotado, sedeB, 500); // excedente: hay de dónde trasladar
  await celda(pCritico, sedeA, 10);
  await celda(pExcesivo, sedeA, 10_000);
  await celda(pMargen, sedeA, 500);
  await celda(pBloqueado, sedeA, 40, { reservada: 5 });
  await celda(pCuarentena, sedeA, 40, { cuarentena: 4 });

  // ── Demanda de los últimos 30 días ───────────────────────────────────────
  await vender(pAgotado, sedeA, 30, 2, 10); // 60 u → 2/día, disponible 0
  await vender(pCritico, sedeA, 30, 2, 10); // 60 u → 2/día, cobertura 5 días
  await vender(pExcesivo, sedeA, 30, 1, 10); // 30 u → 1/día, cobertura 10.000
  await vender(pMargen, sedeA, 40, 1, 10); // margen del 5 %
});

describe("generarAlertasStock", () => {
  it("marca como agotado lo que está en cero y aún se vende", async () => {
    const alertas = await generarAlertasStock();
    const a = alertas.find((x) => x.tipo === "STOCK_AGOTADO");
    expect(a).toBeDefined();
    expect(a!.productoId).toBe(pAgotado);
    expect(a!.sucursalId).toBe(sedeA);
    // 2 u/día × 7 días de reposición × 4.000 de margen unitario.
    expect(a!.impactoEstimado).toBeCloseTo(2 * UMBRALES.diasReposicion * 4_000, 0);
  });

  it("no marca como agotado lo que está en cero pero ya nadie compra", async () => {
    await prisma.venta.deleteMany({ where: { productoId: pAgotado } });
    const alertas = await generarAlertasStock();
    expect(alertas.some((x) => x.productoId === pAgotado)).toBe(false);
  });

  it("marca como crítico lo que se agota antes del umbral de cobertura", async () => {
    const a = (await generarAlertasStock()).find((x) => x.tipo === "STOCK_CRITICO");
    expect(a?.productoId).toBe(pCritico);
    // Faltan las unidades para llegar a 14 días: 2 × 14 − 10 = 18.
    expect(a!.unidadesAfectadas).toBe(18);
  });

  it("una celda no puede salir en dos alertas de stock a la vez", async () => {
    const alertas = await generarAlertasStock();
    const claves = alertas.map((x) => `${x.productoId}:${x.sucursalId}`);
    expect(new Set(claves).size).toBe(claves.length);
  });

  it("marca el sobrestock solo cuando hay dinero de verdad parado", async () => {
    const a = (await generarAlertasStock()).find((x) => x.tipo === "STOCK_EXCESIVO");
    expect(a?.productoId).toBe(pExcesivo);
    // (10.000 − 1 × 180) × 1.000 de costo.
    expect(a!.impactoEstimado).toBeCloseTo(9_820 * 1_000, 0);

    // Con un costo simbólico el mismo exceso no llega al mínimo y no se avisa.
    await prisma.producto.update({ where: { id: pExcesivo }, data: { costo: 1 } });
    const b = (await generarAlertasStock()).find((x) => x.productoId === pExcesivo);
    expect(b).toBeUndefined();
  });

  it("descuenta reservada y cuarentena del disponible", async () => {
    // 6 unidades físicas, 5 reservadas: solo 1 disponible frente a 2/día.
    await prisma.inventario.updateMany({
      where: { productoId: pBloqueado, sucursalId: sedeA },
      data: { cantidad: 6, reservada: 5 },
    });
    await vender(pBloqueado, sedeA, 30, 2, 10);
    const a = (await generarAlertasStock()).find((x) => x.productoId === pBloqueado);
    expect(a?.tipo).toBe("STOCK_CRITICO");
    expect((a!.evidencia as { disponible: number }).disponible).toBe(1);
  });

  it("respeta el límite por regla", async () => {
    const alertas = await generarAlertasStock({ ...UMBRALES, limitePorRegla: 1 });
    for (const tipo of ["STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO"]) {
      expect(alertas.filter((x) => x.tipo === tipo).length).toBeLessThanOrEqual(1);
    }
  });
});

describe("generarAlertasVentas", () => {
  beforeEach(async () => {
    // El mes pasado facturó; este mes, casi nada.
    await vender(pFondo, sedeCaida, 20, 5, 45);
    await vender(pFondo, sedeCaida, 1, 1, 5);
  });

  it("detecta la caída y calcula lo que se deja de ganar", async () => {
    const a = (await generarAlertasVentas()).find((x) => x.sucursalId === sedeCaida);
    expect(a).toBeDefined();
    expect((a!.evidencia as { caidaPct: number }).caidaPct).toBeGreaterThan(90);
    expect(a!.impactoEstimado).toBeGreaterThan(0);
  });

  it("no avisa de una sede sin historial previo con el que comparar", async () => {
    // Sede A solo tiene ventas de los últimos 30 días: `previo` es cero, y una
    // división por cero daría una caída infinita en vez de ninguna.
    const alertas = await generarAlertasVentas();
    expect(alertas.some((x) => x.sucursalId === sedeA)).toBe(false);
  });

  it("no avisa si la caída no llega al umbral", async () => {
    const alertas = await generarAlertasVentas({ ...UMBRALES, caidaMinima: 0.999 });
    expect(alertas.some((x) => x.sucursalId === sedeCaida)).toBe(false);
  });
});

describe("generarAlertasMargen", () => {
  it("usa el costo grabado en la venta, no el actual del catálogo", async () => {
    const a = (await generarAlertasMargen()).find((x) => x.productoId === pMargen);
    expect(a).toBeDefined();
    expect((a!.evidencia as { margenPct: number }).margenPct).toBeCloseTo(5, 1);

    // Se abarata el producto HOY. El margen histórico no puede cambiar: las
    // ventas de ayer se hicieron al costo de ayer. Sin el snapshot del Bloque
    // 1A esta alerta desaparecería sola al tocar el catálogo.
    await prisma.producto.update({ where: { id: pMargen }, data: { costo: 1_000 } });
    const b = (await generarAlertasMargen()).find((x) => x.productoId === pMargen);
    expect(b).toBeDefined();
    expect((b!.evidencia as { margenPct: number }).margenPct).toBeCloseTo(5, 1);
  });

  it("no marca productos con margen sano", async () => {
    const alertas = await generarAlertasMargen();
    expect(alertas.some((x) => x.productoId === pAgotado)).toBe(false);
  });

  it("ignora las ventas fuera de la ventana", async () => {
    await prisma.venta.updateMany({
      where: { productoId: pMargen },
      data: { createdAt: haceDias(200) },
    });
    const alertas = await generarAlertasMargen();
    expect(alertas.some((x) => x.productoId === pMargen)).toBe(false);
  });
});

describe("generarAlertasClientes", () => {
  beforeEach(async () => {
    const i = await prisma.cliente.create({
      data: { nombre: "Ferretería Larga Ausencia", tipo: "MINORISTA" },
    });
    const a = await prisma.cliente.create({
      data: { nombre: "Abarrotes Siempre Aquí", tipo: "MINORISTA" },
    });
    clienteInactivo = i.id;
    clienteActivo = a.id;
    await vender(pFondo, sedeA, 10, 1, 120, { clienteId: clienteInactivo });
    await vender(pFondo, sedeA, 10, 1, 90, { clienteId: clienteInactivo });
    await vender(pFondo, sedeA, 10, 1, 90, { clienteId: clienteActivo });
    await vender(pFondo, sedeA, 1, 1, 2, { clienteId: clienteActivo });
  });

  it("marca al que dejó de comprar y no al que compró la semana pasada", async () => {
    const alertas = await generarAlertasClientes();
    const ids = alertas.map((x) => x.clienteId);
    expect(ids).toContain(clienteInactivo);
    expect(ids).not.toContain(clienteActivo);
  });

  it("no publica ningún dato personal del cliente en el texto", async () => {
    const a = (await generarAlertasClientes()).find((x) => x.clienteId === clienteInactivo);
    expect(a!.causaRaiz).not.toContain("Larga Ausencia");
    expect(a!.accionSugerida).not.toContain("Larga Ausencia");
    expect(JSON.stringify(a!.evidencia)).not.toContain("Larga Ausencia");
  });

  it("proyecta el impacto sobre el margen que aportaba por día", async () => {
    const a = (await generarAlertasClientes()).find((x) => x.clienteId === clienteInactivo);
    const ev = a!.evidencia as { margenPorDia: number; diasSinComprar: number };
    expect(a!.impactoEstimado).toBeCloseTo(ev.margenPorDia * ev.diasSinComprar, 0);
  });
});

describe("bloqueos de stock", () => {
  it("la reserva salta por la fecha del ledger, no por la de la celda", async () => {
    await asientoBloqueo(pBloqueado, sedeA, "reservada", 40);

    // Cualquier venta de la misma celda actualiza `Inventario.updatedAt`. Si la
    // antigüedad saliera de ahí, esta reserva parecería de hoy mismo.
    await prisma.inventario.updateMany({
      where: { productoId: pBloqueado, sucursalId: sedeA },
      data: { cantidad: { increment: 1 } },
    });

    const a = (await generarAlertasReservas())[0];
    expect(a?.productoId).toBe(pBloqueado);
    expect((a.evidencia as { diasQuieto: number }).diasQuieto).toBeGreaterThanOrEqual(
      UMBRALES.diasReservaEstancada,
    );
    expect(a.impactoEstimado).toBeCloseTo(5 * 30_000, 0);
  });

  it("no avisa de una reserva de anteayer", async () => {
    await asientoBloqueo(pBloqueado, sedeA, "reservada", 2);
    expect(await generarAlertasReservas()).toHaveLength(0);
  });

  it("avisa de la cuarentena prolongada y no de la reciente", async () => {
    await asientoBloqueo(pCuarentena, sedeA, "cuarentena", 60);
    const alertas = await generarAlertasCuarentena();
    expect(alertas[0]?.productoId).toBe(pCuarentena);
    expect(alertas[0].impactoEstimado).toBeCloseTo(4 * 50_000, 0);

    await prisma.movimientoInventario.deleteMany();
    await asientoBloqueo(pCuarentena, sedeA, "cuarentena", 5);
    expect(await generarAlertasCuarentena()).toHaveLength(0);
  });

  it("una reserva sin asiento en el ledger no se puede fechar y no salta", async () => {
    // Es deliberado: antes no avisar que inventarse una antigüedad.
    expect(await generarAlertasReservas()).toHaveLength(0);
  });
});

describe("cierre automático por desaparición del problema", () => {
  // Una alerta que deja de detectarse no puede quedarse abierta para siempre:
  // un tablero con problemas ya inexistentes deja de leerse a los pocos días.
  // Pero cerrarla tampoco es gratis, y de ahí las tres condiciones que se
  // comprueban aquí: que se cierre cuando toca, que vuelva si el problema
  // vuelve, y que jamás le quite de las manos a nadie lo que está atendiendo.

  /** Deja `pCritico` con existencias de sobra: deja de ser crítico. */
  const resolverElProblema = () =>
    prisma.inventario.updateMany({
      where: { productoId: pCritico, sucursalId: sedeA },
      data: { cantidad: 5_000 },
    });

  /** Lo devuelve a la situación de partida. */
  const devolverElProblema = () =>
    prisma.inventario.updateMany({
      where: { productoId: pCritico, sucursalId: sedeA },
      data: { cantidad: 10 },
    });

  // findFirstOrThrow y no findUniqueOrThrow: desde FC-B la clave es unica POR
  // ORGANIZACION (@@unique([organizationId, clave])), asi que ya no identifica
  // una fila por si sola. La extension de tenancy anade el filtro.
  const laDelCritico = () =>
    prisma.alerta.findFirstOrThrow({
      where: { clave: `STOCK_CRITICO:${pCritico}:${sedeA}` },
    });

  it("pasa a NO_APLICA cuando el problema deja de detectarse", async () => {
    await detectarTodas();
    expect((await laDelCritico()).estado).toBe("NUEVA");

    await resolverElProblema();
    const resumen = await detectarTodas();

    const a = await laDelCritico();
    expect(a.estado).toBe("NO_APLICA");
    expect(resumen.cerradas).toBeGreaterThan(0);
    expect(a.notas).toContain("Problema resuelto automáticamente");
    // La evidencia conserva lo que había y añade el registro del cierre.
    const ev = a.evidencia as Record<string, unknown>;
    expect(ev.cierreAutomatico).toMatchObject({
      motivo: "la regla dejó de detectar el problema",
    });
    expect(ev.disponible).toBeDefined();
  });

  it("no es RESUELTA: nadie hizo nada y el histórico no debe decir que sí", async () => {
    await detectarTodas();
    await resolverElProblema();
    await detectarTodas();
    expect((await laDelCritico()).estado).not.toBe("RESUELTA");
  });

  it("vuelve a NUEVA si el problema reaparece", async () => {
    await detectarTodas();
    await resolverElProblema();
    await detectarTodas();
    expect((await laDelCritico()).estado).toBe("NO_APLICA");

    await devolverElProblema();
    const resumen = await detectarTodas();

    const a = await laDelCritico();
    expect(a.estado).toBe("NUEVA");
    expect(resumen.reabiertas).toBeGreaterThan(0);
    expect(a.notas).toContain("Problema reapareció");
    // Y sigue conservando la nota del cierre anterior: el historial no se pisa.
    expect(a.notas).toContain("Problema resuelto automáticamente");
    expect((a.evidencia as Record<string, unknown>).reaparecio).toMatchObject({
      estadoAnterior: "NO_APLICA",
    });
  });

  it("no cierra la que alguien está atendiendo", async () => {
    await detectarTodas();
    const a = await laDelCritico();
    await actualizarEstadoAlerta(a.id, "EN_PROCESO", "compras la está mirando");

    await resolverElProblema();
    await detectarTodas();

    const despues = await laDelCritico();
    expect(despues.estado).toBe("EN_PROCESO");
    // Ni le toca las notas: quien la atiende puede estar a mitad del traslado
    // que hizo desaparecer el problema, y cerrársela por debajo le borraría de
    // la bandeja el trabajo que acaba de hacer.
    expect(despues.notas).toBe("compras la está mirando");
  });

  it("no toca las alertas de una regla que no se ejecutó", async () => {
    await detectarTodas();
    const antes = await prisma.alerta.count({ where: { tipo: "MARGEN_BAJO" } });
    expect(antes).toBeGreaterThan(0);

    // Se guarda solo lo que ve la regla de stock, declarando sus tres tipos.
    // Las de margen no aparecen en la lista, pero tampoco se barrieron: su
    // ausencia no significa que el problema se acabara.
    await guardarAlertas(await generarAlertasStock(), [
      "STOCK_AGOTADO",
      "STOCK_CRITICO",
      "STOCK_EXCESIVO",
    ]);

    const vivas = await prisma.alerta.count({
      where: { tipo: "MARGEN_BAJO", estado: "NUEVA" },
    });
    expect(vivas).toBe(antes);
  });

  it("sin declarar reglas barridas no cierra nada", async () => {
    await detectarTodas();
    await resolverElProblema();
    // `guardarAlertas` sin `tiposEvaluados` es el modo seguro por defecto.
    await guardarAlertas(await generarAlertasStock());
    expect((await laDelCritico()).estado).toBe("NUEVA");
  });

  it("un problema que cae por debajo del límite no se da por desaparecido", async () => {
    // El caso que rompería el cierre automático: la regla encuentra más casos
    // de los que puede emitir. Los que quedan fuera del corte siguen siendo
    // problemas reales, y su ausencia del resultado no puede leerse como que se
    // resolvieron.
    await detectarTodas();
    const criticas = await prisma.alerta.count({ where: { tipo: "STOCK_CRITICO" } });
    expect(criticas).toBeGreaterThan(0);

    // Se vuelve a correr con un límite de cero: ninguna cabría por impacto.
    const resumen = await detectarTodas({ ...UMBRALES, limitePorRegla: 0 });

    const siguenVivas = await prisma.alerta.count({
      where: { tipo: "STOCK_CRITICO", estado: "NUEVA" },
    });
    expect(siguenVivas).toBe(criticas);
    expect(resumen.cerradas).toBe(0);
  });

  it("NO_APLICA no se puede poner a mano", async () => {
    await detectarTodas();
    const a = await laDelCritico();
    // Es un estado que solo escribe el sistema. Quien quiera decir "esto no me
    // interesa" tiene DESCARTADA; mezclarlos haría imposible saber después
    // cuántas alertas se apagaron solas.
    await expect(actualizarEstadoAlerta(a.id, "NO_APLICA")).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("desde NO_APLICA se puede corregir a mano", async () => {
    await detectarTodas();
    await resolverElProblema();
    await detectarTodas();
    const a = await laDelCritico();

    // Alguien sabe que sí hubo una intervención y lo deja constar.
    const corregida = await actualizarEstadoAlerta(a.id, "RESUELTA", "lo repuso bodega");
    expect(corregida.estado).toBe("RESUELTA");
    expect(corregida.resueltaEn).not.toBeNull();
  });
});

describe("persistencia y estados", () => {
  it("no duplica alertas al volver a detectar", async () => {
    const primera = await detectarTodas();
    const segunda = await detectarTodas();
    expect(segunda.nuevas).toBe(0);
    expect(segunda.detectadas).toBe(primera.detectadas);
    expect(await prisma.alerta.count()).toBe(primera.nuevas);
  });

  it("conserva el estado EN_PROCESO al reejecutar la detección", async () => {
    await detectarTodas();
    const a = await prisma.alerta.findFirstOrThrow({ where: { tipo: "STOCK_AGOTADO" } });
    await actualizarEstadoAlerta(a.id, "EN_PROCESO", "lo está viendo compras");

    await detectarTodas();
    const despues = await prisma.alerta.findUniqueOrThrow({ where: { id: a.id } });
    expect(despues.estado).toBe("EN_PROCESO");
    expect(despues.notas).toBe("lo está viendo compras");
  });

  it("reabre una alerta resuelta si el problema sigue ahí", async () => {
    await detectarTodas();
    const a = await prisma.alerta.findFirstOrThrow({ where: { tipo: "STOCK_AGOTADO" } });
    await actualizarEstadoAlerta(a.id, "RESUELTA");

    const resumen = await detectarTodas();
    expect(resumen.reabiertas).toBeGreaterThan(0);
    const despues = await prisma.alerta.findUniqueOrThrow({ where: { id: a.id } });
    expect(despues.estado).toBe("NUEVA");
    expect(despues.resueltaEn).toBeNull();
  });

  it("rechaza una transición imposible", async () => {
    await detectarTodas();
    const a = await prisma.alerta.findFirstOrThrow();
    await actualizarEstadoAlerta(a.id, "RESUELTA");
    await expect(actualizarEstadoAlerta(a.id, "EN_PROCESO")).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("da 404 con un id que no existe y 400 con uno inválido", async () => {
    await expect(actualizarEstadoAlerta(999_999, "RESUELTA")).rejects.toBeInstanceOf(AppError);
    await expect(actualizarEstadoAlerta(0, "RESUELTA")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("lista ordenando por impacto y filtra por sede y estado", async () => {
    await detectarTodas();
    const todas = await listarAlertas({ limite: 100 });
    for (let i = 1; i < todas.length; i++) {
      expect(todas[i - 1].impactoEstimado).toBeGreaterThanOrEqual(todas[i].impactoEstimado);
    }
    const deA = await listarAlertas({ sucursalId: sedeA, limite: 100 });
    expect(deA.every((x) => x.sucursalId === sedeA)).toBe(true);
    expect(deA.length).toBeGreaterThan(0);

    const abiertas = await listarAlertas({ soloAbiertas: true, limite: 100 });
    expect(abiertas.every((x) => x.estado === "NUEVA" || x.estado === "EN_PROCESO")).toBe(true);
  });

  it("toda alerta guardada explica la causa y propone una acción", async () => {
    await detectarTodas();
    const alertas = await prisma.alerta.findMany();
    expect(alertas.length).toBeGreaterThan(0);
    for (const a of alertas) {
      expect(a.causaRaiz.trim().length).toBeGreaterThan(20);
      expect(a.accionSugerida.trim().length).toBeGreaterThan(10);
      expect(a.impactoEstimado).toBeGreaterThanOrEqual(0);
      expect(a.evidencia).not.toBeNull();
    }
  });
});

// ── El total real frente al tamaño de la página ───────────────────────────────
//
// ── Por qué esta suite existe ────────────────────────────────────────────────
//
// Porque pasó. Con 66 alertas abiertas en una sede y un tope de 20, el endpoint
// devolvía `total: 20` —`alertas.length` medido DESPUÉS del `take`— y el agente
// respondió "Hay 20 alertas abiertas" a una persona. No se equivocó: leyó una
// clave llamada "total" y la repitió.
//
// ── Por qué siembra a mano en vez de usar los detectores ────────────────────
//
// Porque hacen falta cantidades EXACTAS —0, 7, 20, 66— para fijar los bordes, y
// cuántas alertas produce un detector depende del fixture. Aquí lo que se
// comprueba es el conteo, no la detección.

describe("listarAlertasConTotal: el total es del conjunto, no de la página", () => {
  let sede: number;

  /** Crea `n` alertas abiertas del tipo dado, con impactos decrecientes. */
  async function sembrar(
    n: number,
    tipo: "STOCK_AGOTADO" | "STOCK_EXCESIVO",
    prefijo: string,
    estado: "NUEVA" | "RESUELTA" = "NUEVA",
  ) {
    for (let i = 0; i < n; i++) {
      await prisma.alerta.create({
        data: {
          clave: `CONTEO-${prefijo}-${i}`,
          tipo,
          severidad: "MEDIA",
          estado,
          sucursalId: sede,
          causaRaiz: `Sembrada para la prueba de conteo, número ${i} de ${n}.`,
          accionSugerida: "ninguna, es un fixture",
          impactoEstimado: 1000 - i,
          unidadesAfectadas: 1,
          evidencia: {},
        },
      });
    }
  }

  // La sede se crea en el `beforeEach` de ESTA suite, no en un `beforeAll`: el
  // `beforeEach` del fichero llama a `limpiar()`, que borra todas las
  // sucursales. Un `beforeAll` la crearía una vez y la primera limpieza se la
  // llevaría, dejando un fallo de clave foránea que no apunta a nada.
  beforeEach(async () => {
    const s = await prisma.sucursal.create({
      data: { codigo: "CONTEO-01", nombre: "Sede de conteo" },
    });
    sede = s.id;
  });

  it("0 alertas: total 0 y página vacía", async () => {
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(0);
    expect(r.alertas).toHaveLength(0);
  });

  it("7 alertas con tope 20: el total coincide con las filas", async () => {
    await sembrar(7, "STOCK_AGOTADO", "a");
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(7);
    expect(r.alertas).toHaveLength(7);
    expect(r.totalCount > r.alertas.length).toBe(false);
  });

  it("exactamente 20 con tope 20: lleno NO es cortado", async () => {
    // El borde que importa: 20 filas y total 20 tiene que ser indistinguible de
    // "esto es todo", y 20 filas con total 21 tiene que dejar de serlo.
    await sembrar(20, "STOCK_AGOTADO", "b");
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(20);
    expect(r.alertas).toHaveLength(20);
    expect(r.totalCount > r.alertas.length).toBe(false);
  });

  it("66 alertas con tope 20: el caso real", async () => {
    await sembrar(66, "STOCK_AGOTADO", "c");
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(66);
    expect(r.alertas).toHaveLength(20);
    expect(r.totalCount > r.alertas.length).toBe(true);
  });

  it("CONTROL POSITIVO: sin el count, el total sería 20", async () => {
    // Si alguien volviera a calcular el total desde la página, este caso y el
    // anterior darían lo mismo. Se afirma la diferencia, no solo el valor.
    await sembrar(66, "STOCK_AGOTADO", "d");
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.alertas.length).toBe(20);
    expect(r.totalCount).not.toBe(r.alertas.length);
    expect(r.totalCount).toBeGreaterThan(r.alertas.length);
  });

  it("el filtro `tipo` acota el conteo igual que las filas", async () => {
    await sembrar(30, "STOCK_AGOTADO", "e");
    await sembrar(12, "STOCK_EXCESIVO", "f");

    const agotados = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipo: "STOCK_AGOTADO", limite: 20,
    });
    const excesivos = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipo: "STOCK_EXCESIVO", limite: 20,
    });
    const todas = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });

    expect(agotados.totalCount).toBe(30);
    expect(excesivos.totalCount).toBe(12);
    expect(todas.totalCount).toBe(42);
    // CONTROL POSITIVO del filtro: si el `where` no llegara al count, los tres
    // darían 42 y la prueba de arriba pasaría igual.
    expect(agotados.totalCount).not.toBe(todas.totalCount);
    expect(excesivos.totalCount).not.toBe(todas.totalCount);
    // Y las filas respetan el mismo filtro.
    expect(agotados.alertas.every((a) => a.tipo === "STOCK_AGOTADO")).toBe(true);
    expect(excesivos.alertas.every((a) => a.tipo === "STOCK_EXCESIVO")).toBe(true);
  });

  it("`soloAbiertas` excluye las cerradas del conteo, no solo de las filas", async () => {
    await sembrar(9, "STOCK_AGOTADO", "g", "NUEVA");
    await sembrar(5, "STOCK_AGOTADO", "h", "RESUELTA");

    const abiertas = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    const sinFiltro = await listarAlertasConTotal({ sucursalId: sede, limite: 20 });

    expect(abiertas.totalCount).toBe(9);
    expect(sinFiltro.totalCount).toBe(14);
    expect(abiertas.alertas.every((a) => a.estado === "NUEVA" || a.estado === "EN_PROCESO")).toBe(true);
  });

  it("el conteo no cruza organizaciones", async () => {
    await sembrar(66, "STOCK_AGOTADO", "i");

    // Desde otra organización, la misma sucursalId no devuelve nada y, sobre
    // todo, no devuelve CUÁNTAS hay: un conteo que atravesara el inquilino
    // sería una fuga aunque las filas no salieran.
    const ajena = await conTenant(ORG_B, () =>
      listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 }),
    );
    expect(ajena.totalCount).toBe(0);
    expect(ajena.alertas).toHaveLength(0);

    // CONTROL POSITIVO: en la propia sí están.
    const propia = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    expect(propia.totalCount).toBe(66);
  });

  it("`listarAlertas` sigue devolviendo un array, con la misma página", async () => {
    await sembrar(66, "STOCK_AGOTADO", "j");
    const soloFilas = await listarAlertas({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const conTotal = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    expect(Array.isArray(soloFilas)).toBe(true);
    expect(soloFilas).toHaveLength(20);
    expect(soloFilas.map((a) => a.id)).toEqual(conTotal.alertas.map((a) => a.id));
  });
});

// ── El reparto por tipo: de QUÉ son, no sólo cuántas ─────────────────────────
//
// ── Por qué hace falta además del total ──────────────────────────────────────
//
// Porque la página va ordenada por impacto económico, y un sobrestock inmoviliza
// cientos de miles mientras un agotado no tiene capital parado. En la sede real,
// de 66 alertas abiertas las 20 primeras fueron 19 sobrestocks y un cliente
// inactivo: las 26 de agotado y las 14 de crítico no salían por ningún lado. El
// total decía 66 y seguía sin decir que faltaban 26 productos.
//
// ── Por qué el fixture es heterogéneo y con importes distintos ───────────────
//
// Porque un reparto que ignorara `tipo` daría el mismo número a los tres grupos,
// y un fixture con cantidades iguales lo dejaría pasar. Las cantidades son
// distintas a propósito —26/14/22, las observadas— y los importes están
// ordenados al revés que las cantidades, para que el sesgo que explica la página
// quede afirmado y no supuesto.

describe("listarAlertasConTotal: el reparto por tipo y su importe", () => {
  let sede: number;

  /** Alertas abiertas de un tipo, con el importe que se le indique. */
  async function sembrarTipo(
    n: number,
    tipo: "STOCK_AGOTADO" | "STOCK_CRITICO" | "STOCK_EXCESIVO" | "CLIENTE_INACTIVO",
    marca: string,
    impactoUnitario: number,
    estado: "NUEVA" | "RESUELTA" = "NUEVA",
  ) {
    for (let i = 0; i < n; i++) {
      await prisma.alerta.create({
        data: {
          clave: `TIPOS-${marca}-${i}`,
          tipo,
          severidad: "MEDIA",
          estado,
          sucursalId: sede,
          causaRaiz: `Sembrada para el reparto por tipo, ${i + 1} de ${n}.`,
          accionSugerida: "ninguna, es un fixture",
          impactoEstimado: impactoUnitario,
          unidadesAfectadas: 1,
          evidencia: {},
        },
      });
    }
  }

  // Igual que la suite anterior: la sede se crea aquí porque el `beforeEach` del
  // fichero llama a `limpiar()`, que borra todas las sucursales.
  beforeEach(async () => {
    const s = await prisma.sucursal.create({
      data: { codigo: "TIPOS-01", nombre: "Sede de reparto" },
    });
    sede = s.id;
  });

  /** El fixture heterogéneo: cantidades e importes deliberadamente cruzados. */
  async function fixture() {
    // 26 agotados a 84.000 = 2.184.000
    await sembrarTipo(26, "STOCK_AGOTADO", "ago", 84_000);
    // 14 criticos a 22.000 = 308.000  (los menos, y los que menos pesan)
    await sembrarTipo(14, "STOCK_CRITICO", "cri", 22_000);
    // 22 excesivos a 869.000 = 19.118.000  (los que menos son de los tres
    // grandes y los que mas pesan: el sesgo que vacia la pagina de quiebres)
    await sembrarTipo(22, "STOCK_EXCESIVO", "exc", 869_000);
  }

  it("cuenta cada tipo por separado, con datos heterogéneos", async () => {
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const porTipo = Object.fromEntries(r.porTipo.map((f) => [f.tipo, f._count._all]));
    expect(porTipo).toEqual({
      STOCK_AGOTADO: 26,
      STOCK_CRITICO: 14,
      STOCK_EXCESIVO: 22,
    });
  });

  it("los conteos por tipo suman el total", async () => {
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const suma = r.porTipo.reduce((a, f) => a + f._count._all, 0);
    expect(suma).toBe(r.totalCount);
    expect(r.totalCount).toBe(62);
  });

  it("CONTROL POSITIVO: los tres son distintos, así que no pasa si se ignora `tipo`", async () => {
    // Si el groupBy no agrupara por tipo, los tres valdrían 62 y la prueba de
    // "suman el total" pasaría igual. Aquí se afirma que difieren.
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const valores = r.porTipo.map((f) => f._count._all).sort((a, b) => a - b);
    expect(valores).toEqual([14, 22, 26]);
    expect(new Set(valores).size).toBe(3);
    expect(r.porTipo).toHaveLength(3);
  });

  it("`_sum` coincide con un SUM independiente por tipo", async () => {
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });

    for (const fila of r.porTipo) {
      // Consulta aparte, sin groupBy: si el `_sum` sumara el conjunto entero en
      // vez de cada grupo, esto lo delata.
      const aparte = await prisma.alerta.aggregate({
        where: { sucursalId: sede, tipo: fila.tipo, estado: { in: ["NUEVA", "EN_PROCESO"] } },
        _sum: { impactoEstimado: true },
      });
      expect(Math.round(fila._sum.impactoEstimado ?? 0)).toBe(
        Math.round(aparte._sum.impactoEstimado ?? 0),
      );
    }
  });

  it("el importe revela el sesgo: menos sobrestocks que agotados, y pesan diez veces más", async () => {
    // Es la razón de ser de `impactByType`. Con solo conteos, "22 sobrestocks"
    // y "26 agotados" parecen comparables; con importes no lo son.
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const imp = Object.fromEntries(
      r.porTipo.map((f) => [f.tipo, Math.round(f._sum.impactoEstimado ?? 0)]),
    );
    expect(imp.STOCK_AGOTADO).toBe(2_184_000);
    expect(imp.STOCK_CRITICO).toBe(308_000);
    expect(imp.STOCK_EXCESIVO).toBe(19_118_000);
    expect(imp.STOCK_EXCESIVO).toBeGreaterThan(imp.STOCK_AGOTADO * 5);
  });

  it("un tipo ausente NO aparece, ni con cero", async () => {
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const tipos = r.porTipo.map((f) => f.tipo);
    expect(tipos).not.toContain("CUARENTENA_PROLONGADA");
    expect(tipos).not.toContain("MARGEN_BAJO");
    expect(tipos).not.toContain("VENTAS_EN_CAIDA");
  });

  it("el filtro `tipo` colapsa el reparto a ese tipo, con el mismo `where`", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipo: "STOCK_CRITICO", limite: 20,
    });
    expect(r.porTipo).toHaveLength(1);
    expect(r.porTipo[0].tipo).toBe("STOCK_CRITICO");
    expect(r.porTipo[0]._count._all).toBe(14);
    expect(r.porTipo[0]._count._all).toBe(r.totalCount);
  });

  it("`soloAbiertas` excluye las cerradas de la página, del total y del reparto", async () => {
    await sembrarTipo(9, "STOCK_AGOTADO", "ab", 1000, "NUEVA");
    await sembrarTipo(5, "STOCK_AGOTADO", "ce", 1000, "RESUELTA");

    const abiertas = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    expect(abiertas.totalCount).toBe(9);
    expect(abiertas.porTipo[0]._count._all).toBe(9);
    expect(Math.round(abiertas.porTipo[0]._sum.impactoEstimado ?? 0)).toBe(9000);

    // CONTROL POSITIVO: sin el filtro están las catorce, también en el reparto.
    const todas = await listarAlertasConTotal({ sucursalId: sede, limite: 20 });
    expect(todas.totalCount).toBe(14);
    expect(todas.porTipo[0]._count._all).toBe(14);
  });

  it("el reparto no cruza organizaciones", async () => {
    await fixture();

    // Un agregado que atravesara el inquilino sería una fuga aunque no saliera
    // ni una fila: diría "allá hay 26 agotados" sin mostrar ninguno.
    const ajena = await conTenant(ORG_B, () =>
      listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 }),
    );
    expect(ajena.porTipo).toEqual([]);
    expect(ajena.totalCount).toBe(0);
    expect(ajena.alertas).toHaveLength(0);

    // CONTROL POSITIVO: en la propia sí están los tres grupos.
    const propia = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    expect(propia.porTipo).toHaveLength(3);
  });

  it("sin alertas el reparto está vacío, no lleno de ceros", async () => {
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.porTipo).toEqual([]);
    expect(r.totalCount).toBe(0);
  });
});

// ── Filtro combinado por varios tipos ────────────────────────────────────────
//
// ── Para qué sirve ──────────────────────────────────────────────────────────
//
// Para preguntar por riesgo de quiebre en una sola consulta. La página va
// ordenada por `impactoEstimado DESC`, y un sobrestock inmoviliza cientos de
// miles mientras un agotado no tiene capital parado: en la sede real, de 66
// alertas abiertas las 20 primeras fueron 19 sobrestocks y un cliente inactivo.
// Las 26 de agotado y las 14 de crítico no cabían. Filtrando a esos dos tipos,
// la página se llena de quiebres sin tocar el orden.
//
// ── Lo que NO hace ─────────────────────────────────────────────────────────
//
// No cambia el orden ni el límite. La prioridad financiera del sobrestock sigue
// siendo la que era; lo que cambia es qué conjunto se ordena.

describe("listarAlertasConTotal: filtro por varios tipos", () => {
  let sede: number;

  async function sembrar(
    n: number,
    tipo: "STOCK_AGOTADO" | "STOCK_CRITICO" | "STOCK_EXCESIVO" | "CLIENTE_INACTIVO",
    marca: string,
    impactoUnitario: number,
  ) {
    for (let i = 0; i < n; i++) {
      await prisma.alerta.create({
        data: {
          clave: `COMBI-${marca}-${i}`,
          tipo,
          severidad: "MEDIA",
          estado: "NUEVA",
          sucursalId: sede,
          causaRaiz: `Sembrada para el filtro combinado, ${i + 1} de ${n}.`,
          accionSugerida: "ninguna, es un fixture",
          impactoEstimado: impactoUnitario - i,
          unidadesAfectadas: 1,
          evidencia: {},
        },
      });
    }
  }

  // La sede se crea aquí porque el `beforeEach` del fichero llama a `limpiar()`,
  // que borra todas las sucursales.
  beforeEach(async () => {
    const s = await prisma.sucursal.create({
      data: { codigo: "COMBI-01", nombre: "Sede del filtro combinado" },
    });
    sede = s.id;
  });

  /** El fixture: los cuatro tipos, con los sobrestocks pesando mucho más. */
  async function fixture() {
    await sembrar(26, "STOCK_AGOTADO", "ago", 84_000);
    await sembrar(14, "STOCK_CRITICO", "cri", 22_000);
    await sembrar(22, "STOCK_EXCESIVO", "exc", 869_000);
    await sembrar(3, "CLIENTE_INACTIVO", "cli", 1_120_000);
  }

  it("CONTROL POSITIVO: sin filtro, el fixture trae los cuatro tipos", async () => {
    // Sin esto, la prueba de abajo pasaría igual con un fixture que no tuviera
    // sobrestocks ni clientes inactivos, y no demostraría que los excluye.
    await fixture();
    const r = await listarAlertasConTotal({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const tipos = r.porTipo.map((f) => f.tipo).sort();
    expect(tipos).toEqual([
      "CLIENTE_INACTIVO", "STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO",
    ]);
    expect(r.totalCount).toBe(65);
  });

  it("agotado + crítico devuelve ÚNICAMENTE esos dos", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    // Toda fila de la página es de uno de los dos.
    expect(
      r.alertas.every((a) => a.tipo === "STOCK_AGOTADO" || a.tipo === "STOCK_CRITICO"),
    ).toBe(true);
    // Y el conteo es la suma de los dos, no el del conjunto.
    expect(r.totalCount).toBe(40);
  });

  it("sobrestock y cliente inactivo quedan FUERA, explícitamente", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    const tipos = r.porTipo.map((f) => f.tipo);
    expect(tipos).not.toContain("STOCK_EXCESIVO");
    expect(tipos).not.toContain("CLIENTE_INACTIVO");
    expect(r.alertas.some((a) => a.tipo === "STOCK_EXCESIVO")).toBe(false);
    expect(r.alertas.some((a) => a.tipo === "CLIENTE_INACTIVO")).toBe(false);
    // Y en el texto que viajaría al modelo tampoco aparecen.
    expect(JSON.stringify(r.alertas)).not.toContain("STOCK_EXCESIVO");
  });

  it("los agregados honran el mismo filtro que la página", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    const porTipo = Object.fromEntries(r.porTipo.map((f) => [f.tipo, f._count._all]));
    expect(porTipo).toEqual({ STOCK_AGOTADO: 26, STOCK_CRITICO: 14 });
    // La suma de los conteos es el total: página, conteo y agregados comparten
    // el mismo `where` por construcción.
    const suma = r.porTipo.reduce((a, f) => a + f._count._all, 0);
    expect(suma).toBe(r.totalCount);
    // Y el importe sólo de esos dos.
    const imp = Object.fromEntries(
      r.porTipo.map((f) => [f.tipo, Math.round(f._sum.impactoEstimado ?? 0)]),
    );
    expect(Object.keys(imp).sort()).toEqual(["STOCK_AGOTADO", "STOCK_CRITICO"]);
  });

  it("parcialidad y página se calculan sobre el conjunto filtrado", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    expect(r.totalCount).toBe(40);
    expect(r.alertas).toHaveLength(20);
    expect(r.totalCount > r.alertas.length).toBe(true);
  });

  it("un solo tipo en la lista equivale al escalar", async () => {
    await fixture();
    const conLista = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipos: ["STOCK_CRITICO"], limite: 20,
    });
    const conEscalar = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipo: "STOCK_CRITICO", limite: 20,
    });
    expect(conLista.totalCount).toBe(conEscalar.totalCount);
    expect(conLista.totalCount).toBe(14);
    expect(conLista.alertas.map((a) => a.id)).toEqual(conEscalar.alertas.map((a) => a.id));
  });

  it("los tres tipos de stock a la vez", async () => {
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO"],
      limite: 20,
    });
    expect(r.totalCount).toBe(62);
    expect(r.porTipo.map((f) => f.tipo)).not.toContain("CLIENTE_INACTIVO");
  });

  it("el orden NO cambia: impacto desc y fecha desc", async () => {
    // Lo que el filtro cambia es el conjunto, no su orden. La prioridad
    // financiera del sobrestock sigue intacta donde aplica.
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    const impactos = r.alertas.map((a) => a.impactoEstimado);
    for (let i = 1; i < impactos.length; i++) {
      expect(impactos[i - 1]).toBeGreaterThanOrEqual(impactos[i]);
    }
    // Y los agotados, que pesan más que los críticos en el fixture, van primero.
    expect(r.alertas[0].tipo).toBe("STOCK_AGOTADO");
  });

  it("`soloAbiertas` sigue aplicándose junto a la lista", async () => {
    await sembrar(5, "STOCK_AGOTADO", "ab", 1000);
    await prisma.alerta.updateMany({
      where: { clave: { startsWith: "COMBI-ab-" } },
      data: { estado: "RESUELTA" },
    });
    await sembrar(7, "STOCK_AGOTADO", "nu", 2000);

    const r = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipos: ["STOCK_AGOTADO"], limite: 20,
    });
    expect(r.totalCount).toBe(7);
  });

  it("el filtro combinado no cruza organizaciones", async () => {
    await fixture();
    const ajena = await conTenant(ORG_B, () =>
      listarAlertasConTotal({
        sucursalId: sede,
        soloAbiertas: true,
        tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
        limite: 20,
      }),
    );
    expect(ajena.totalCount).toBe(0);
    expect(ajena.alertas).toHaveLength(0);
    expect(ajena.porTipo).toEqual([]);

    // CONTROL POSITIVO: en la propia sí están.
    const propia = await listarAlertasConTotal({
      sucursalId: sede,
      soloAbiertas: true,
      tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"],
      limite: 20,
    });
    expect(propia.totalCount).toBe(40);
  });

  it("una lista vacía no filtra nada, y no rompe", async () => {
    // El servicio no es la frontera: quien llama ya rechaza la lista vacía con
    // 400. Si aun así llegara, debe comportarse como si no hubiera filtro, no
    // como un `IN ()` que no devuelve nada.
    await fixture();
    const r = await listarAlertasConTotal({
      sucursalId: sede, soloAbiertas: true, tipos: [], limite: 20,
    });
    expect(r.totalCount).toBe(65);
  });
});
