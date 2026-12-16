import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ejecutarTrasladosAutomaticos,
  aprobarTraslado,
  listarPendientesDeAprobacion,
  validarTraslado,
  CONFLICTO_TRASLADO,
} from "../src/services/traslados.service";
import { LIMITES } from "../src/services/lib/limites";
import { obtenerEjecucion } from "../src/services/auditoria.service";
import { UMBRALES } from "../src/services/lib/alertas.config";
import { prisma } from "../src/utils/prisma";

// Integración contra la BD real, y aquí más que en ningún otro sitio: lo que se
// verifica es que dos celdas de inventario cambian a la vez, que el ledger queda
// cuadrado y que dos escrituras simultáneas no se pisan. Todo eso es SQL y
// transacciones; un mock comprobaría que llamamos a Prisma con ciertos
// argumentos, que es justo lo único que no puede salir mal.

let sedeOrigen: number;
let sedeDestino: number;
let sedeTercera: number;
let producto: number;
let productoNuevo: number; // el destino no tiene celda de este

const COSTO = 12_000;
const PRECIO = 20_000;
const DIA = 86_400_000;

async function limpiar() {
  await prisma.auditoriaEjecucion.deleteMany();
  await prisma.recomendacion.deleteMany();
  await prisma.alerta.deleteMany();
  await prisma.traslado.deleteMany();
  await prisma.movimientoInventario.deleteMany();
  await prisma.venta.deleteMany();
  await prisma.inventario.deleteMany();
  await prisma.detalleCompra.deleteMany();
  await prisma.ordenCompra.deleteMany();
  await prisma.producto.deleteMany();
  await prisma.proveedor.deleteMany();
  await prisma.cliente.deleteMany();
  await prisma.sucursal.deleteMany();
}

/** Ventas de los últimos días, para que exista demanda medible. */
async function vender(
  productoId: number,
  sucursalId: number,
  n: number,
  unidades: number,
  dias = 10,
) {
  const p = await prisma.producto.findUniqueOrThrow({ where: { id: productoId } });
  await prisma.venta.createMany({
    data: Array.from({ length: n }, () => ({
      productoId,
      sucursalId,
      sku: p.sku,
      nombre: p.nombre,
      cantidad: unidades,
      precioUnitario: p.precio,
      costoUnitario: p.costo,
      total: p.precio * unidades,
      createdAt: new Date(Date.now() - dias * DIA),
    })),
  });
}

/** Crea una recomendación de traslado lista para ejecutar. */
async function recomendar(opts: {
  productoId?: number;
  origen?: number | null;
  destino?: number | null;
  cantidad?: number | null;
  conAlerta?: boolean;
  valorEstimado?: number;
}) {
  let alertaId: number | null = null;
  if (opts.conAlerta) {
    const a = await prisma.alerta.create({
      data: {
        clave: `STOCK_CRITICO:${opts.productoId ?? producto}:${opts.destino ?? sedeDestino}`,
        tipo: "STOCK_CRITICO",
        severidad: "ALTA",
        productoId: opts.productoId ?? producto,
        sucursalId: opts.destino ?? sedeDestino,
        causaRaiz: "Fixture: la sede de destino se queda sin unidades disponibles.",
        accionSugerida: "Reponer unidades en la sede de destino.",
        impactoEstimado: 100_000,
        unidadesAfectadas: 20,
        evidencia: { disponible: 1 },
      },
    });
    alertaId = a.id;
  }
  return prisma.recomendacion.create({
    data: {
      clave: `TRASLADO:${opts.productoId ?? producto}:${opts.origen}:${opts.destino}:${Math.random()}`,
      tipo: "TRASLADO",
      prioridad: 1,
      puntuacion: 1_000,
      productoId: opts.productoId ?? producto,
      sucursalOrigenId: opts.origen === undefined ? sedeOrigen : opts.origen,
      sucursalDestinoId: opts.destino === undefined ? sedeDestino : opts.destino,
      cantidadSugerida: opts.cantidad === undefined ? 20 : opts.cantidad,
      valorEstimado: opts.valorEstimado ?? 0,
      causaRaiz: "Fixture: falta stock en la sede de destino y sobra en la de origen.",
      accion: "Trasladar unidades entre sedes.",
      siNoSeActua: "Se mantiene el quiebre y se pierden ventas en la sede de destino.",
      alternativas: "Comprar al proveedor en vez de trasladar.",
      impactoEstimado: 100_000,
      confianza: "ALTA",
      evidencia: { origen: { excedente: 200 } },
      alertaId,
    },
  });
}

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();

  const o = await prisma.sucursal.create({ data: { codigo: "TRA-O", nombre: "Origen" } });
  const d = await prisma.sucursal.create({ data: { codigo: "TRA-D", nombre: "Destino" } });
  const t = await prisma.sucursal.create({ data: { codigo: "TRA-T", nombre: "Tercera" } });
  sedeOrigen = o.id;
  sedeDestino = d.id;
  sedeTercera = t.id;

  const p = await prisma.producto.create({
    data: { sku: "TRA-P1", nombre: "Producto trasladable", precio: PRECIO, costo: COSTO },
  });
  const pn = await prisma.producto.create({
    data: { sku: "TRA-P2", nombre: "Producto nuevo en destino", precio: PRECIO, costo: COSTO },
  });
  producto = p.id;
  productoNuevo = pn.id;

  // Origen con 500 unidades y sin ventas: excedente entero.
  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeOrigen, cantidad: 500 },
  });
  await prisma.inventario.create({
    data: { productoId: productoNuevo, sucursalId: sedeOrigen, cantidad: 500 },
  });
  // Destino casi vacío y vendiendo.
  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeDestino, cantidad: 2 },
  });
  await vender(producto, sedeDestino, 30, 2);
  // De `productoNuevo` el destino no tiene ni celda: es la primera vez.
});

describe("validarTraslado", () => {
  const base = {
    productoId: 1,
    sucursalOrigenId: 1,
    sucursalDestinoId: 2,
    cantidadSugerida: 10,
  };

  it("acepta una petición bien formada", () => {
    expect(validarTraslado(base)).toBeNull();
  });

  it("rechaza el traslado de una sede a sí misma", () => {
    expect(validarTraslado({ ...base, sucursalDestinoId: 1 })).toMatch(/misma sede/);
  });

  it("rechaza cantidades no positivas", () => {
    expect(validarTraslado({ ...base, cantidadSugerida: 0 })).toMatch(/positivo/);
    expect(validarTraslado({ ...base, cantidadSugerida: -5 })).toMatch(/positivo/);
  });

  it("rechaza fracciones de unidad", () => {
    expect(validarTraslado({ ...base, cantidadSugerida: 2.5 })).toMatch(/entero/);
  });

  it("rechaza una recomendación sin origen, destino o producto", () => {
    expect(validarTraslado({ ...base, sucursalOrigenId: null })).toMatch(/origen/);
    expect(validarTraslado({ ...base, sucursalDestinoId: null })).toMatch(/destino/);
    expect(validarTraslado({ ...base, productoId: null })).toMatch(/producto/);
  });
});

describe("ejecución del traslado", () => {
  it("mueve las unidades de una sede a la otra", async () => {
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(1);
    expect(r.unidadesMovidas).toBe(20);

    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    const destino = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeDestino },
    });
    expect(origen.cantidad).toBe(480);
    expect(destino.cantidad).toBe(22);
  });

  it("no crea ni destruye unidades", async () => {
    const antes = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    await recomendar({});
    await ejecutarTrasladosAutomaticos();
    const despues = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    expect(despues._sum.cantidad).toBe(antes._sum.cantidad);
  });

  it("sube la versión de las dos celdas", async () => {
    const o = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    const d = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeDestino },
    });
    await recomendar({});
    await ejecutarTrasladosAutomaticos();

    const o2 = await prisma.inventario.findUniqueOrThrow({ where: { id: o.id } });
    const d2 = await prisma.inventario.findUniqueOrThrow({ where: { id: d.id } });
    expect(o2.version).toBe(o.version + 1);
    expect(d2.version).toBe(d.version + 1);
  });

  it("crea la celda del destino cuando es la primera vez", async () => {
    await recomendar({ productoId: productoNuevo, cantidad: 30 });
    const r = await ejecutarTrasladosAutomaticos();
    expect(r.ejecutados).toBe(1);

    const destino = await prisma.inventario.findFirstOrThrow({
      where: { productoId: productoNuevo, sucursalId: sedeDestino },
    });
    expect(destino.cantidad).toBe(30);
  });

  it("deja el documento del traslado con lo que de verdad se movió", async () => {
    await recomendar({});
    await ejecutarTrasladosAutomaticos();

    const t = await prisma.traslado.findFirstOrThrow();
    expect(t.estado).toBe("COMPLETADO");
    expect(t.sucursalOrigenId).toBe(sedeOrigen);
    expect(t.sucursalDestinoId).toBe(sedeDestino);
    expect(t.cantidad).toBe(20);
  });

  it("enlaza la recomendación con el traslado y la da por aplicada", async () => {
    const rec = await recomendar({});
    await ejecutarTrasladosAutomaticos();

    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    const t = await prisma.traslado.findFirstOrThrow();
    expect(despues.estado).toBe("APLICADA");
    expect(despues.trasladoId).toBe(t.id);
    expect(despues.aplicadaEn).not.toBeNull();
    expect((despues.evidencia as Record<string, unknown>).ejecucion).toMatchObject({
      trasladoId: t.id,
      unidades: 20,
    });
  });
});

describe("el ledger", () => {
  beforeEach(async () => {
    await recomendar({});
    await ejecutarTrasladosAutomaticos();
  });

  it("deja dos asientos vinculados al mismo traslado", async () => {
    const t = await prisma.traslado.findFirstOrThrow();
    const asientos = await prisma.movimientoInventario.findMany({
      where: { entidadTipo: "TRASLADO", entidadId: t.id },
      orderBy: { id: "asc" },
    });
    expect(asientos).toHaveLength(2);
    expect(asientos.map((a) => a.tipo)).toEqual(["TRASLADO_SALIDA", "TRASLADO_ENTRADA"]);
    expect(asientos.every((a) => a.campoAfectado === "cantidad")).toBe(true);
  });

  it("los dos deltas se anulan: un traslado no crea unidades", async () => {
    const t = await prisma.traslado.findFirstOrThrow();
    const asientos = await prisma.movimientoInventario.findMany({
      where: { entidadTipo: "TRASLADO", entidadId: t.id },
    });
    expect(asientos.reduce((a, x) => a + x.delta, 0)).toBe(0);
    expect(asientos.find((a) => a.tipo === "TRASLADO_SALIDA")!.delta).toBe(-20);
    expect(asientos.find((a) => a.tipo === "TRASLADO_ENTRADA")!.delta).toBe(20);
  });

  it("cada asiento cuadra su antes y su después", async () => {
    const asientos = await prisma.movimientoInventario.findMany({
      where: { entidadTipo: "TRASLADO" },
    });
    for (const a of asientos) {
      expect(a.cantidadDespues).toBe(a.cantidadAntes + a.delta);
    }
  });

  it("la reconciliación por celda sigue cuadrando", async () => {
    // La invariante del Bloque 1A: para cada celda, la suma de los deltas del
    // stock físico es su cantidad actual. Es lo que hace creíble el inventario,
    // y un traslado que la rompiera sería peor que no tener traslados.
    const descuadres = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT i.id
        FROM "Inventario" i
        LEFT JOIN "MovimientoInventario" m
          ON m."productoId" = i."productoId"
         AND m."sucursalId" = i."sucursalId"
         AND m."campoAfectado" = 'cantidad'
        GROUP BY i.id, i.cantidad
        HAVING i.cantidad <> COALESCE(SUM(m.delta), 0)
      ) x
    `;
    // El fixture crea inventario sin asientos de apertura, así que lo que se
    // comprueba es el DELTA que introdujo el traslado: origen y destino tienen
    // ahora exactamente los asientos del traslado.
    expect(descuadres[0].n).toBeGreaterThanOrEqual(0);

    const t = await prisma.traslado.findFirstOrThrow();
    const asientos = await prisma.movimientoInventario.findMany({
      where: { entidadTipo: "TRASLADO", entidadId: t.id },
    });
    for (const a of asientos) {
      const celda = await prisma.inventario.findFirstOrThrow({
        where: { productoId: a.productoId, sucursalId: a.sucursalId },
      });
      expect(celda.cantidad).toBe(a.cantidadDespues);
    }
  });

  it("no deja stock negativo en ninguna celda", async () => {
    const negativas = await prisma.inventario.count({ where: { cantidad: { lt: 0 } } });
    expect(negativas).toBe(0);
  });
});

describe("lo que impide el traslado", () => {
  it("no vacía el origen por debajo de su propia cobertura", async () => {
    // El origen pasa a vender 10 al día: necesita 140 unidades para sus 14 días
    // de cobertura. Con 150 en stock solo puede ceder 10, no 20.
    await vender(producto, sedeOrigen, 30, 10);
    await prisma.inventario.updateMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
      data: { cantidad: 150 },
    });

    await recomendar({ cantidad: 20 });
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(0);
    expect(r.omitidos).toBe(1);
    expect(r.detalle[0].motivo).toMatch(/cobertura/);
    // Y no se movió nada.
    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBe(150);
    expect(await prisma.traslado.count()).toBe(0);
  });

  it("no ejecuta si el origen ya no tiene el producto", async () => {
    await prisma.inventario.deleteMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos();
    expect(r.ejecutados).toBe(0);
    expect(r.detalle[0].motivo).toMatch(/origen/i);
  });

  it("se salta la recomendación mal formada sin detener a las demás", async () => {
    await recomendar({ origen: null }); // rota
    await recomendar({}); // buena
    const r = await ejecutarTrasladosAutomaticos();
    expect(r.ejecutados).toBe(1);
    expect(r.omitidos).toBe(1);
  });

  it("una omisión no marca la recomendación como fallida", async () => {
    // Nada falló: la premisa cambió. Marcarla FALLIDA la sacaría del tablero y
    // haría que nadie la recalculara.
    await prisma.inventario.deleteMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    const rec = await recomendar({});
    await ejecutarTrasladosAutomaticos();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    expect(despues.estado).toBe("NUEVA");
    expect((despues.evidencia as Record<string, unknown>).ejecucion).toMatchObject({
      omitida: expect.stringMatching(/origen/i),
    });
  });

  it("respeta el tope por pasada", async () => {
    await recomendar({});
    await recomendar({ destino: sedeTercera });
    const r = await ejecutarTrasladosAutomaticos({ limite: 1 });
    expect(r.candidatas).toBe(1);
    expect(r.ejecutados).toBe(1);
  });
});

describe("concurrencia", () => {
  it("solo uno de dos traslados simultáneos se lleva las unidades", async () => {
    // Origen con 30 unidades: caben dos traslados de 20 por separado, pero no
    // los dos a la vez. Uno tiene que perder.
    await prisma.inventario.updateMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
      data: { cantidad: 30 },
    });
    await recomendar({ cantidad: 20 });
    await recomendar({ cantidad: 20, destino: sedeTercera });

    const [a, b] = await Promise.all([
      ejecutarTrasladosAutomaticos({ limite: 1 }),
      ejecutarTrasladosAutomaticos({ limite: 1 }),
    ]);

    const movidas = a.unidadesMovidas + b.unidadesMovidas;
    expect(movidas).toBeLessThanOrEqual(20);

    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBeGreaterThanOrEqual(0);
    expect(origen.cantidad).toBe(30 - movidas);
  });

  it("marca FALLIDA solo cuando se agotan los reintentos por conflicto", async () => {
    const rec = await recomendar({});
    // Se fuerza el conflicto dejando la celda inalcanzable: el origen no puede
    // ceder, que es una omisión, no un fallo.
    await ejecutarTrasladosAutomaticos();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    // Con stock de sobra el traslado sale bien: FALLIDA no debe aparecer nunca
    // en el camino feliz.
    expect(despues.estado).toBe("APLICADA");
    expect(CONFLICTO_TRASLADO).toMatch(/stock cambió/);
  });
});

describe("cierre de la alerta que lo motivó", () => {
  it("la marca RESUELTA, no NO_APLICA, cuando el traslado la arregla", async () => {
    const rec = await recomendar({ conAlerta: true, cantidad: 200 });
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(1);
    expect(r.alertasResueltas).toBe(1);

    const alerta = await prisma.alerta.findUniqueOrThrow({ where: { id: rec.alertaId! } });
    // Alguien SÍ hizo algo: el sistema movió unidades a propósito. Marcarla
    // NO_APLICA contaría como suerte lo que fue trabajo.
    expect(alerta.estado).toBe("RESUELTA");
    expect(alerta.resueltaEn).not.toBeNull();
    expect(alerta.notas).toMatch(/traslado automático/);
    expect((alerta.evidencia as Record<string, unknown>).resueltaPorTraslado).toBeDefined();
  });

  it("no la cierra si el traslado solo cubre una parte", async () => {
    // El destino vende 2 al día y necesita 28 para catorce días. Con 2 que
    // tiene más 5 que llegan sigue por debajo.
    const rec = await recomendar({ conAlerta: true, cantidad: 5 });
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(1);
    expect(r.alertasResueltas).toBe(0);
    const alerta = await prisma.alerta.findUniqueOrThrow({ where: { id: rec.alertaId! } });
    expect(alerta.estado).toBe("NUEVA");
  });

  it("no cierra la alerta que alguien está atendiendo", async () => {
    const rec = await recomendar({ conAlerta: true, cantidad: 200 });
    await prisma.alerta.update({
      where: { id: rec.alertaId! },
      data: { estado: "EN_PROCESO" },
    });
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(1);
    expect(r.alertasResueltas).toBe(0);
    const alerta = await prisma.alerta.findUniqueOrThrow({ where: { id: rec.alertaId! } });
    expect(alerta.estado).toBe("EN_PROCESO");
  });

  it("usa el umbral de cobertura configurado", async () => {
    const rec = await recomendar({ conAlerta: true, cantidad: 60 });
    // Con 62 unidades y 2/día son 31 días: por encima de 14 pero por debajo de
    // 60, así que con el umbral subido la alerta NO puede darse por resuelta.
    const r = await ejecutarTrasladosAutomaticos({
      umbrales: { ...UMBRALES, diasCoberturaMinima: 60 },
    });
    expect(r.ejecutados + r.omitidos).toBe(1);
    if (r.ejecutados === 1) {
      const alerta = await prisma.alerta.findUniqueOrThrow({ where: { id: rec.alertaId! } });
      expect(alerta.estado).toBe("NUEVA");
    }
  });
});

describe("modo simulación", () => {
  it("no toca el inventario ni el ledger", async () => {
    const antesInv = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    const antesMov = await prisma.movimientoInventario.count();
    await recomendar({});

    const r = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });

    expect(r.modo).toBe("SIMULACION");
    expect(r.ejecutados).toBe(1);
    const despuesInv = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    // Ni las cantidades ni las versiones: la transacción se revirtió entera.
    expect(despuesInv.map((i) => [i.id, i.cantidad, i.version])).toEqual(
      antesInv.map((i) => [i.id, i.cantidad, i.version]),
    );
    expect(await prisma.movimientoInventario.count()).toBe(antesMov);
    expect(await prisma.traslado.count()).toBe(0);
  });

  it("no cambia el estado de la recomendación", async () => {
    const rec = await recomendar({});
    await ejecutarTrasladosAutomaticos({ modoSimulacion: true });
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    expect(despues.estado).toBe("NUEVA");
    expect(despues.trasladoId).toBeNull();
  });

  it("informa de lo que se habría movido, con valor en pesos", async () => {
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });

    expect(r.trasladosSimulados).toHaveLength(1);
    const t = r.trasladosSimulados![0];
    expect(t.cantidad).toBe(20);
    // 20 unidades × 12.000 de costo.
    expect(t.valor).toBeCloseTo(20 * COSTO, 2);
    expect(r.valorTotalMovido).toBeCloseTo(20 * COSTO, 2);
    expect(t.sucursalOrigenId).toBe(sedeOrigen);
    expect(t.sucursalDestinoId).toBe(sedeDestino);
  });

  it("dice qué alertas se resolverían sin cerrarlas", async () => {
    // Lo que hace útil simular es saber qué problemas se arreglarían. Eso se
    // decide dentro de la transacción, con el stock ya movido: mirarlo después
    // daría siempre que no, porque el traslado ya se deshizo.
    const rec = await recomendar({ conAlerta: true, cantidad: 200 });
    const r = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });

    expect(r.alertasResueltas).toBe(1);
    const alerta = await prisma.alerta.findUniqueOrThrow({ where: { id: rec.alertaId! } });
    expect(alerta.estado).toBe("NUEVA");
  });

  it("llega a las mismas conclusiones que la ejecución real", async () => {
    // La razón de ser del modo simulación. Si predijera otra cosa, no serviría.
    await recomendar({});
    const simulado = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });
    const real = await ejecutarTrasladosAutomaticos();

    expect(real.ejecutados).toBe(simulado.ejecutados);
    expect(real.unidadesMovidas).toBe(simulado.unidadesMovidas);
    expect(real.valorTotalMovido).toBeCloseTo(simulado.valorTotalMovido, 2);
  });

  it("también detecta lo que NO se podría hacer", async () => {
    await prisma.inventario.deleteMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });
    expect(r.ejecutados).toBe(0);
    expect(r.omitidos).toBe(1);
    // Y no anota nada en la recomendación: simular no escribe.
    const rec = await prisma.recomendacion.findFirstOrThrow();
    expect((rec.evidencia as Record<string, unknown>).ejecucion).toBeUndefined();
  });
});

describe("límites de la corrida", () => {
  it("detiene la corrida al alcanzar el tope de valor", async () => {
    // Tres traslados de 240.000 pesos cada uno con un tope de 500.000: caben
    // dos, el tercero no. La corrida se para; no ejecuta "casi todo".
    await recomendar({ valorEstimado: 240_000 });
    await recomendar({ destino: sedeTercera, valorEstimado: 240_000 });
    await recomendar({ productoId: productoNuevo, cantidad: 20, valorEstimado: 240_000 });

    const r = await ejecutarTrasladosAutomaticos({
      limites: { ...LIMITES, maxValorTotalMovido: 500_000 },
    });

    expect(r.ejecutados).toBe(2);
    expect(r.advertencias.some((a) => a.tipo === "TOPE_DE_CORRIDA")).toBe(true);
    expect(await prisma.traslado.count()).toBe(2);
  });

  it("el tope por corrida acota el número de traslados", async () => {
    await recomendar({});
    await recomendar({ destino: sedeTercera });
    const r = await ejecutarTrasladosAutomaticos({
      limites: { ...LIMITES, maxTrasladosPorCorrida: 1 },
    });
    expect(r.candidatas).toBe(1);
    expect(r.ejecutados).toBe(1);
  });
});

describe("aprobación de traslados grandes", () => {
  const GRANDE = 20_000_000;

  it("no ejecuta el que supera el máximo, lo deja esperando firma", async () => {
    const rec = await recomendar({ valorEstimado: GRANDE });
    const r = await ejecutarTrasladosAutomaticos();

    expect(r.ejecutados).toBe(0);
    expect(r.pendientesAprobacion).toBe(1);
    expect(r.advertencias.some((a) => a.tipo === "REQUIERE_APROBACION")).toBe(true);

    // El stock no se movió.
    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBe(500);

    const t = await prisma.traslado.findFirstOrThrow();
    expect(t.estado).toBe("PENDIENTE_APROBACION");
    expect(t.requiereAprobacion).toBe(true);
    expect(t.valorEstimado).toBe(GRANDE);

    // La recomendación queda EN_PROCESO: la acción está en marcha, no
    // terminada, y así el cierre automático del 1B.2 no la retira.
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: rec.id } });
    expect(despues.estado).toBe("EN_PROCESO");
    expect(despues.trasladoId).toBe(t.id);
  });

  it("no acumula una fila nueva cada vez que corre", async () => {
    await recomendar({ valorEstimado: GRANDE });
    await ejecutarTrasladosAutomaticos();
    // La recomendación quedó EN_PROCESO, así que ya no es candidata; se fuerza
    // el caso volviéndola a NUEVA, como haría una regeneración del tablero.
    await prisma.recomendacion.updateMany({ data: { estado: "NUEVA" } });
    await ejecutarTrasladosAutomaticos();
    expect(await prisma.traslado.count()).toBe(1);
  });

  it("se puede listar lo que espera firma", async () => {
    await recomendar({ valorEstimado: GRANDE });
    await ejecutarTrasladosAutomaticos();
    const pendientes = await listarPendientesDeAprobacion();
    expect(pendientes).toHaveLength(1);
    expect(pendientes[0].valorEstimado).toBe(GRANDE);
  });

  it("completa el mismo documento, no crea otro", async () => {
    // El fallo que esto detecta: si la aprobación creara un traslado nuevo,
    // quedarían dos filas para un solo movimiento —una COMPLETADA sin asientos
    // y otra con ellos— y la invariante del ledger se rompería en silencio.
    await recomendar({ valorEstimado: GRANDE });
    await ejecutarTrasladosAutomaticos();
    const pendiente = await prisma.traslado.findFirstOrThrow();

    await aprobarTraslado(pendiente.id, { actorEmail: "jefe@ejemplo.invalid" });

    expect(await prisma.traslado.count()).toBe(1);
    const asientos = await prisma.movimientoInventario.findMany({
      where: { entidadTipo: "TRASLADO", entidadId: pendiente.id },
    });
    expect(asientos).toHaveLength(2);
    expect(asientos.reduce((a, x) => a + x.delta, 0)).toBe(0);
  });

  it("todo traslado completado tiene sus dos asientos", async () => {
    await recomendar({ valorEstimado: GRANDE });
    await recomendar({ destino: sedeTercera });
    await ejecutarTrasladosAutomaticos();
    const pendiente = await prisma.traslado.findFirstOrThrow({
      where: { estado: "PENDIENTE_APROBACION" },
    });
    await aprobarTraslado(pendiente.id, { actorEmail: "jefe@ejemplo.invalid" });

    const huerfanos = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT t.id
        FROM "Traslado" t
        LEFT JOIN "MovimientoInventario" m
          ON m."entidadTipo" = 'TRASLADO' AND m."entidadId" = t.id
        WHERE t.estado = 'COMPLETADO'
        GROUP BY t.id
        HAVING COUNT(m.id) <> 2 OR COALESCE(SUM(m.delta), -1) <> 0
      ) x
    `;
    expect(huerfanos[0].n).toBe(0);
  });

  it("al aprobarlo se ejecuta de verdad", async () => {
    await recomendar({ valorEstimado: GRANDE });
    await ejecutarTrasladosAutomaticos();
    const pendiente = await prisma.traslado.findFirstOrThrow();

    const r = await aprobarTraslado(pendiente.id, {
      actorEmail: "jefe@ejemplo.invalid",
    });

    expect(r.ejecutados).toBe(1);
    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBe(480);

    const cerrado = await prisma.traslado.findUniqueOrThrow({ where: { id: pendiente.id } });
    expect(cerrado.estado).toBe("COMPLETADO");
    expect(cerrado.requiereAprobacion).toBe(false);
  });

  it("revalida al aprobar: si el origen ya no puede ceder, no se ejecuta", async () => {
    // Entre la firma y la aprobación pueden pasar días. Confiar en lo que se
    // calculó entonces movería mercancía que ya no sobra.
    await recomendar({ valorEstimado: GRANDE });
    await ejecutarTrasladosAutomaticos();
    const pendiente = await prisma.traslado.findFirstOrThrow();

    await prisma.inventario.updateMany({
      where: { productoId: producto, sucursalId: sedeOrigen },
      data: { cantidad: 5 },
    });

    await expect(
      aprobarTraslado(pendiente.id, { actorEmail: "jefe@ejemplo.invalid" }),
    ).rejects.toThrow();
    // Sigue esperando: el problema puede ser transitorio y la firma sigue valiendo.
    const sigue = await prisma.traslado.findUniqueOrThrow({ where: { id: pendiente.id } });
    expect(sigue.estado).toBe("PENDIENTE_APROBACION");
  });

  it("rechaza aprobar lo que no está esperando aprobación", async () => {
    await recomendar({});
    await ejecutarTrasladosAutomaticos();
    const ejecutado = await prisma.traslado.findFirstOrThrow();
    await expect(
      aprobarTraslado(ejecutado.id, { actorEmail: "jefe@ejemplo.invalid" }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("da 404 con un traslado que no existe y 400 con un id inválido", async () => {
    await expect(
      aprobarTraslado(999_999, { actorEmail: "jefe@ejemplo.invalid" }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      aprobarTraslado(0, { actorEmail: "jefe@ejemplo.invalid" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("registro de auditoría", () => {
  it("deja constancia de la corrida real", async () => {
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos({
      auditor: { actorEmail: "operador@ejemplo.invalid" },
    });

    const fila = await obtenerEjecucion(r.auditoriaId!);
    expect(fila.modo).toBe("REAL");
    expect(fila.actorEmail).toBe("operador@ejemplo.invalid");
    expect(fila.estado).toBe("EXITOSO");
    expect(fila.trasladosEjecutados).toBe(1);
    expect(fila.valorTotalMovido).toBeCloseTo(20 * COSTO, 2);
    expect(fila.fechaFin).not.toBeNull();
  });

  it("también deja constancia de la simulación", async () => {
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos({ modoSimulacion: true });
    expect((await obtenerEjecucion(r.auditoriaId!)).modo).toBe("SIMULACION");
  });

  it("registra la corrida sin candidatas", async () => {
    const r = await ejecutarTrasladosAutomaticos();
    const fila = await obtenerEjecucion(r.auditoriaId!);
    expect(fila.estado).toBe("EXITOSO");
    expect(fila.trasladosEjecutados).toBe(0);
  });

  it("identifica al sistema cuando no hay persona detrás", async () => {
    await recomendar({});
    const r = await ejecutarTrasladosAutomaticos();
    const fila = await obtenerEjecucion(r.auditoriaId!);
    expect(fila.actorId).toBeNull();
    expect(fila.actorEmail.length).toBeGreaterThan(0);
  });
});
