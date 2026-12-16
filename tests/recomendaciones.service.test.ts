import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { detectarTodas } from "../src/services/alertas.service";
import {
  generarRecomendaciones,
  listarRecomendaciones,
  tableroDeSede,
  tableroGeneral,
  actualizarEstadoRecomendacion,
  puntuar,
  calcularImpactoEconomico,
  priorizarRecomendaciones,
} from "../src/services/recomendaciones.service";
import { UMBRALES } from "../src/services/lib/alertas.config";
import { prisma } from "../src/utils/prisma";
import { conTenant } from "../src/tenancy/contexto";
import { ORG_B } from "./setup";

// Lo que se comprueba aquí es la decisión, no el formato: si hay de dónde traer
// la mercancía debe salir un TRASLADO y no una compra, si no lo hay debe salir
// una REPOSICION, y la sede que cede no puede quedarse por debajo de su propia
// cobertura. Eso último es la diferencia entre un sistema de traslados en el que
// se confía y uno que resuelve un quiebre creando otro.

const DIA = 86_400_000;
const haceDias = (d: number) => new Date(Date.now() - d * DIA);

let sedeFalta: number; // la que se quedó sin stock
let sedeSobra: number; // la que tiene excedente de sobra
let sedeJusta: number; // tiene stock, pero justo el que necesita

let pTraslado: number;
let pSinOrigen: number;
let pSobrante: number;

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

async function vender(
  productoId: number,
  sucursalId: number,
  n: number,
  unidades: number,
  dias: number,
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
      createdAt: haceDias(dias),
    })),
  });
}

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();

  const f = await prisma.sucursal.create({ data: { codigo: "REC-F", nombre: "Sede Falta" } });
  const s = await prisma.sucursal.create({ data: { codigo: "REC-S", nombre: "Sede Sobra" } });
  const j = await prisma.sucursal.create({ data: { codigo: "REC-J", nombre: "Sede Justa" } });
  sedeFalta = f.id;
  sedeSobra = s.id;
  sedeJusta = j.id;

  const t = await prisma.producto.create({
    data: { sku: "REC-TRAS", nombre: "Con origen", precio: 20_000, costo: 12_000 },
  });
  const n = await prisma.producto.create({
    data: { sku: "REC-COMP", nombre: "Sin origen", precio: 20_000, costo: 12_000 },
  });
  const x = await prisma.producto.create({
    data: { sku: "REC-SOBR", nombre: "Sobrante", precio: 5_000, costo: 3_000 },
  });
  pTraslado = t.id;
  pSinOrigen = n.id;
  pSobrante = x.id;

  // ── Producto con origen posible ──────────────────────────────────────────
  await prisma.inventario.create({
    data: { productoId: pTraslado, sucursalId: sedeFalta, cantidad: 0 },
  });
  await prisma.inventario.create({
    data: { productoId: pTraslado, sucursalId: sedeSobra, cantidad: 400 },
  });
  // La sede justa vende 4/día y tiene 56: exactamente 14 días. No puede ceder.
  await prisma.inventario.create({
    data: { productoId: pTraslado, sucursalId: sedeJusta, cantidad: 56 },
  });
  await vender(pTraslado, sedeFalta, 30, 3, 10); // 90 u → 3/día
  await vender(pTraslado, sedeJusta, 30, 4, 10); // 120 u → 4/día
  // La sede que sobra no vende nada: sus 400 unidades son excedente entero.

  // ── Producto sin ningún origen posible ───────────────────────────────────
  await prisma.inventario.create({
    data: { productoId: pSinOrigen, sucursalId: sedeFalta, cantidad: 0 },
  });
  await prisma.inventario.create({
    data: { productoId: pSinOrigen, sucursalId: sedeSobra, cantidad: 2 },
  });
  await vender(pSinOrigen, sedeFalta, 30, 3, 10);
  await vender(pSinOrigen, sedeSobra, 30, 1, 10); // 1/día con 2 unidades: no cede

  // ── Sobrestock: 5.000 unidades para una demanda de 1 al día ──────────────
  await prisma.inventario.create({
    data: { productoId: pSobrante, sucursalId: sedeSobra, cantidad: 5_000 },
  });
  await vender(pSobrante, sedeSobra, 30, 1, 10);
});

describe("puntuar", () => {
  it("ordena primero por dinero", () => {
    expect(puntuar(1_000_000, "MEDIA", 10, 5)).toBeGreaterThan(
      puntuar(100_000, "MEDIA", 10, 5),
    );
  });

  it("adelanta lo más grave y lo más urgente con el mismo dinero en juego", () => {
    expect(puntuar(100_000, "CRITICA", 10, 5)).toBeGreaterThan(
      puntuar(100_000, "MEDIA", 10, 5),
    );
    expect(puntuar(100_000, "MEDIA", 1, 5)).toBeGreaterThan(
      puntuar(100_000, "MEDIA", 30, 5),
    );
  });

  it("la amplitud pesa, pero no arrasa", () => {
    const pocas = puntuar(100_000, "MEDIA", 10, 10);
    const muchas = puntuar(100_000, "MEDIA", 10, 1_000);
    expect(muchas).toBeGreaterThan(pocas);
    // Cien veces más unidades no puede valer cien veces más.
    expect(muchas).toBeLessThan(pocas * 1.5);
  });

  it("nunca es negativa", () => {
    expect(puntuar(-500, "BAJA", 99, -3)).toBe(0);
  });
});

describe("calcularImpactoEconomico", () => {
  it("promete el problema entero solo si la acción lo resuelve entero", () => {
    expect(calcularImpactoEconomico(100_000, 40, 40)).toBe(100_000);
  });

  it("promete solo la parte que cubre una acción parcial", () => {
    expect(calcularImpactoEconomico(100_000, 12, 40)).toBe(30_000);
  });

  it("no promete de más aunque sobren unidades", () => {
    expect(calcularImpactoEconomico(100_000, 500, 40)).toBe(100_000);
  });

  it("no se rompe cuando no hay unidades de por medio", () => {
    // Una revisión de precio no mueve unidades: cubre el problema entero.
    expect(calcularImpactoEconomico(100_000, 0, 0)).toBe(100_000);
    expect(calcularImpactoEconomico(-5, 1, 1)).toBe(0);
  });
});

describe("priorizarRecomendaciones", () => {
  const hacer = (sede: number | null, puntuacion: number) => ({
    sucursalDestinoId: sede,
    puntuacion,
  });

  it("da sitio a la sede pequeña aunque otra tenga problemas más caros", () => {
    const grandes = Array.from({ length: 30 }, (_, i) => hacer(1, 1_000_000 - i));
    const pequena = hacer(2, 10);
    const salida = priorizarRecomendaciones([...grandes, pequena], {
      ...UMBRALES,
      topPorSede: 10,
    });
    expect(salida).toContain(pequena);
    expect(salida.filter((x) => x.sucursalDestinoId === 1)).toHaveLength(10);
  });

  it("las acciones sin sede forman su propio grupo", () => {
    const sinSede = Array.from({ length: 15 }, (_, i) => hacer(null, 100 - i));
    const salida = priorizarRecomendaciones(sinSede, { ...UMBRALES, topPorSede: 10 });
    expect(salida).toHaveLength(10);
  });

  it("devuelve el conjunto ordenado por puntuación", () => {
    const salida = priorizarRecomendaciones(
      [hacer(1, 5), hacer(2, 900), hacer(1, 50)],
      UMBRALES,
    );
    expect(salida.map((x) => x.puntuacion)).toEqual([900, 50, 5]);
  });
});

describe("Balanceo: de dónde sale la mercancía", () => {
  beforeEach(async () => {
    await detectarTodas();
    await generarRecomendaciones();
  });

  it("propone traslado desde la sede con excedente real", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pTraslado, tipo: "TRASLADO" },
    });
    expect(r.sucursalOrigenId).toBe(sedeSobra);
    expect(r.sucursalDestinoId).toBe(sedeFalta);
    expect(r.cantidadSugerida).toBeGreaterThanOrEqual(UMBRALES.minimoTraslado);
  });

  it("nunca elige como origen a la sede que se quedaría sin cobertura", async () => {
    const rs = await prisma.recomendacion.findMany({ where: { tipo: "TRASLADO" } });
    expect(rs.length).toBeGreaterThan(0);
    expect(rs.every((r) => r.sucursalOrigenId !== sedeJusta)).toBe(true);
  });

  it("cuando nadie puede ceder, propone comprar en vez de inventarse un origen", async () => {
    // Se fija la sede: `pSinOrigen` también está crítico en la sede que no
    // puede ceder, así que genera DOS recomendaciones. Un `findFirst` sin sede
    // ni orden devolvía la que quisiera el plan de Postgres, y acababa
    // comprobando una fila distinta según el día.
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pSinOrigen, sucursalDestinoId: sedeFalta },
      orderBy: { id: "asc" },
    });
    expect(r.tipo).toBe("REPOSICION");
    expect(r.sucursalOrigenId).toBeNull();
    expect(r.sucursalDestinoId).toBe(sedeFalta);
  });

  it("no traslada más unidades de las que faltan", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pTraslado, tipo: "TRASLADO" },
    });
    const a = await prisma.alerta.findFirstOrThrow({
      where: { productoId: pTraslado, sucursalId: sedeFalta },
    });
    expect(r.cantidadSugerida!).toBeLessThanOrEqual(Math.max(a.unidadesAfectadas, UMBRALES.minimoTraslado));
  });

  it("el origen y el destino de un traslado nunca coinciden", async () => {
    const rs = await prisma.recomendacion.findMany({ where: { tipo: "TRASLADO" } });
    for (const r of rs) expect(r.sucursalOrigenId).not.toBe(r.sucursalDestinoId);
  });
});

describe("sobrestock", () => {
  // Esta prueba existe por un fallo concreto: la recomendación de liquidar
  // ponía la misma sede como origen Y como destino, describiendo un traslado de
  // una sede a sí misma. La base lo rechaza con
  // `Recomendacion_origen_distinto_destino`, pero el fixture de antes no tenía
  // sobrestock, así que el fallo solo apareció al correrlo contra el ensayo.
  beforeEach(async () => {
    await detectarTodas();
    await generarRecomendaciones();
  });

  it("propone liquidar sin inventarse un traslado a la misma sede", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pSobrante },
    });
    expect(r.tipo).toBe("LIQUIDAR_STOCK");
    expect(r.sucursalOrigenId).toBeNull();
    expect(r.sucursalDestinoId).toBe(sedeSobra);
  });

  it("la acción aparece en el tablero de la sede que tiene el exceso", async () => {
    const { recomendaciones } = await tableroDeSede(sedeSobra);
    expect(recomendaciones.some((x) => x.productoId === pSobrante)).toBe(true);
  });
});

describe("el tablero", () => {
  beforeEach(async () => {
    await detectarTodas();
    await generarRecomendaciones();
  });

  it("responde a las cuatro preguntas en cada recomendación", async () => {
    const rs = await prisma.recomendacion.findMany();
    expect(rs.length).toBeGreaterThan(0);
    for (const r of rs) {
      expect(r.causaRaiz.trim().length).toBeGreaterThan(20); // por qué
      expect(r.accion.trim().length).toBeGreaterThan(10); //     qué hacer
      expect(r.siNoSeActua.trim().length).toBeGreaterThan(20); // qué pasa si no
      expect(r.alternativas.trim().length).toBeGreaterThan(20); // qué más
    }
  });

  it("numera la prioridad desde 1 y sin saltos dentro de cada sede", async () => {
    const { recomendaciones } = await tableroDeSede(sedeFalta);
    expect(recomendaciones.length).toBeGreaterThan(0);
    expect(recomendaciones.map((r) => r.prioridad)).toEqual(
      recomendaciones.map((_, i) => i + 1),
    );
  });

  it("ordena de más a menos puntuación dentro de la sede", async () => {
    const { recomendaciones } = await tableroDeSede(sedeFalta);
    for (let i = 1; i < recomendaciones.length; i++) {
      expect(recomendaciones[i - 1].puntuacion).toBeGreaterThanOrEqual(
        recomendaciones[i].puntuacion,
      );
    }
  });

  it("no devuelve más de las acordadas por sede", async () => {
    const tableros = await tableroGeneral();
    for (const t of tableros) {
      expect(t.recomendaciones.length).toBeLessThanOrEqual(UMBRALES.topPorSede);
    }
  });

  it("resume en una frase lo que hay que hacer hoy", async () => {
    const t = await tableroDeSede(sedeFalta);
    expect(t.resumen.titular).toMatch(/acciones pendientes/);
    expect(t.resumen.impactoTotal).toBeGreaterThan(0);
    expect(t.resumen.alertasAbiertas).toBeGreaterThan(0);
  });

  it("una sede sin nada pendiente lo dice, no devuelve un hueco", async () => {
    await prisma.recomendacion.deleteMany({ where: { sucursalDestinoId: sedeFalta } });
    const t = await tableroDeSede(sedeFalta);
    expect(t.recomendaciones).toHaveLength(0);
    expect(t.resumen.titular).toBe("Sin acciones pendientes hoy.");
  });

  it("marca la confianza según cuántas ventas sustentan la recomendación", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pTraslado, tipo: "TRASLADO" },
    });
    // 90 unidades vendidas en la ventana: muestra de sobra.
    expect(r.confianza).toBe("ALTA");
  });

  it("da 400 con un id inválido y 404 con uno que no existe", async () => {
    await expect(tableroDeSede(0)).rejects.toMatchObject({ statusCode: 400 });
    await expect(tableroDeSede(999_999)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("cierre automático por cierre de la alerta", () => {
  // El defecto que arregla este bloque se vio en el ensayo: al cerrarse una
  // alerta de stock crítico, su TRASLADO seguía en el tablero con sede origen,
  // sede destino y cantidad. El Bloque 1C leería esos tres campos y movería
  // mercancía para resolver un quiebre que ya no existe.

  /** La recomendación de traslado del producto que sí tiene origen. */
  const laDelTraslado = () =>
    prisma.recomendacion.findFirstOrThrow({
      where: { productoId: pTraslado, tipo: "TRASLADO" },
      orderBy: { id: "asc" },
    });

  /** Cierra su alerta sin tocar la recomendación. */
  const cerrarLaAlerta = async () => {
    const r = await laDelTraslado();
    await prisma.alerta.update({
      where: { id: r.alertaId! },
      data: { estado: "NO_APLICA" },
    });
  };

  const reabrirLaAlerta = async () => {
    const r = await laDelTraslado();
    await prisma.alerta.update({
      where: { id: r.alertaId! },
      data: { estado: "NUEVA" },
    });
  };

  beforeEach(async () => {
    await detectarTodas();
    await generarRecomendaciones();
  });

  it("retira del tablero la acción cuya alerta se cerró", async () => {
    expect((await laDelTraslado()).estado).toBe("NUEVA");

    await cerrarLaAlerta();
    const resumen = await generarRecomendaciones();

    const r = await laDelTraslado();
    expect(r.estado).toBe("DESCARTADA");
    expect(resumen.cerradas).toBeGreaterThan(0);
    // El enum no puede distinguir "la retiró una persona" de "se quedó sin
    // objeto", así que la diferencia vive en la evidencia. Sin ella el cambio
    // no sería reversible el día que se añada un estado propio.
    expect(r.evidencia as Record<string, unknown>).toMatchObject({
      cierreAutomatico: {
        motivo: "la alerta que la originó dejó de estar abierta",
        estadoAlerta: "NO_APLICA",
      },
    });
    // Y conserva la evidencia que ya tenía.
    expect((r.evidencia as Record<string, unknown>).origen).toBeDefined();
  });

  it("desaparece del tablero de la sede", async () => {
    const antes = await tableroDeSede(sedeFalta);
    expect(antes.recomendaciones.some((x) => x.tipo === "TRASLADO")).toBe(true);

    await cerrarLaAlerta();
    await generarRecomendaciones();

    const despues = await tableroDeSede(sedeFalta);
    expect(despues.recomendaciones.some((x) => x.tipo === "TRASLADO")).toBe(false);
  });

  it("vuelve al tablero si la alerta se reabre", async () => {
    await cerrarLaAlerta();
    await generarRecomendaciones();
    expect((await laDelTraslado()).estado).toBe("DESCARTADA");

    await reabrirLaAlerta();
    const resumen = await generarRecomendaciones();

    const r = await laDelTraslado();
    expect(r.estado).toBe("NUEVA");
    expect(resumen.reabiertas).toBeGreaterThan(0);
    const ev = r.evidencia as Record<string, unknown>;
    expect(ev.reaperturaAutomatica).toMatchObject({ estadoAnterior: "DESCARTADA" });
    // Se conserva el motivo del cierre: sin él no se sabría si volvió de un
    // descarte manual o de un cierre del sistema.
    expect(ev.cierreAutomatico).toBeDefined();
  });

  it("no retira la que alguien está atendiendo", async () => {
    const r = await laDelTraslado();
    await actualizarEstadoRecomendacion(r.id, "EN_PROCESO");

    await cerrarLaAlerta();
    await generarRecomendaciones();

    const despues = await laDelTraslado();
    expect(despues.estado).toBe("EN_PROCESO");
    // Ni le anota nada: quien la atiende puede estar a mitad del traslado que
    // hizo desaparecer el problema.
    expect((despues.evidencia as Record<string, unknown>).cierreAutomatico).toBeUndefined();
  });

  it("no vuelve a escribir lo que ya estaba cerrado", async () => {
    const r = await laDelTraslado();
    await actualizarEstadoRecomendacion(r.id, "DESCARTADA");
    const marca = (await laDelTraslado()).actualizadaEn;

    await cerrarLaAlerta();
    await generarRecomendaciones();

    const despues = await laDelTraslado();
    expect(despues.estado).toBe("DESCARTADA");
    // Sin marcador: la retiró una persona, no el sistema.
    expect((despues.evidencia as Record<string, unknown>).cierreAutomatico).toBeUndefined();
    expect(despues.actualizadaEn).toEqual(marca);
  });

  it("cierra aunque no quede ninguna alerta abierta", async () => {
    // El caso en el que más importa, y el que un `return` temprano antes del
    // cierre habría dejado sin atender: si se cierran TODAS las alertas no hay
    // ningún borrador que generar, y el tablero se quedaría congelado entero
    // con acciones muertas.
    const vivas = await prisma.recomendacion.count({ where: { estado: "NUEVA" } });
    expect(vivas).toBeGreaterThan(0);

    await prisma.alerta.updateMany({ data: { estado: "NO_APLICA" } });
    const resumen = await generarRecomendaciones();

    expect(resumen.generadas).toBe(0);
    expect(resumen.cerradas).toBe(vivas);
    expect(await prisma.recomendacion.count({ where: { estado: "NUEVA" } })).toBe(0);
  });

  it("retira la acción cuya alerta fue borrada", async () => {
    const r = await laDelTraslado();
    // `onDelete: SetNull` deja la recomendación sin `alertaId`: ya no hay nada
    // que justifique la acción, y sin esta rama se quedaría en el tablero para
    // siempre porque ninguna alerta puede volver a generarla.
    await prisma.alerta.delete({ where: { id: r.alertaId! } });
    const resumen = await generarRecomendaciones();

    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.estado).toBe("DESCARTADA");
    expect(resumen.cerradas).toBeGreaterThan(0);
    expect(despues.evidencia as Record<string, unknown>).toMatchObject({
      cierreAutomatico: { motivo: "la alerta que la originó ya no existe" },
    });
  });

  it("no toca el inventario al cerrar", async () => {
    const antes = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    await cerrarLaAlerta();
    await generarRecomendaciones();
    const despues = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    expect(despues.map((i) => [i.id, i.cantidad, i.version])).toEqual(
      antes.map((i) => [i.id, i.cantidad, i.version]),
    );
  });
});

describe("vínculo con lo que se ejecutó", () => {
  // Los dos campos que anadio el Bloque 1C. Sin ellos, auditar "esta accion,
  // en que acabo" obligaria a cruzar por fecha y producto y confiar en la suerte.
  beforeEach(async () => {
    await detectarTodas();
    await generarRecomendaciones();
  });

  it("nace sin ningún documento asociado", async () => {
    const rs = await prisma.recomendacion.findMany();
    expect(rs.length).toBeGreaterThan(0);
    expect(rs.every((r) => r.trasladoId === null && r.ordenCompraId === null)).toBe(true);
  });

  it("guarda el traslado que la materializó y la da por aplicada", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({
      where: { tipo: "TRASLADO" },
      orderBy: { id: "asc" },
    });
    const t = await prisma.traslado.create({
      data: {
        estado: "COMPLETADO",
        sucursalOrigenId: r.sucursalOrigenId!,
        sucursalDestinoId: r.sucursalDestinoId!,
        productoId: r.productoId!,
        cantidad: r.cantidadSugerida!,
      },
    });
    await prisma.recomendacion.update({
      where: { id: r.id },
      data: { estado: "APLICADA", trasladoId: t.id, aplicadaEn: new Date() },
    });

    const conTraslado = await prisma.recomendacion.findUniqueOrThrow({
      where: { id: r.id },
      include: { traslado: true },
    });
    expect(conTraslado.estado).toBe("APLICADA");
    expect(conTraslado.traslado?.cantidad).toBe(r.cantidadSugerida);
  });

  it("conserva la recomendación aunque se borre el traslado", async () => {
    const r = await prisma.recomendacion.findFirstOrThrow({ where: { tipo: "TRASLADO" } });
    const t = await prisma.traslado.create({
      data: {
        estado: "COMPLETADO",
        sucursalOrigenId: r.sucursalOrigenId!,
        sucursalDestinoId: r.sucursalDestinoId!,
        productoId: r.productoId!,
        cantidad: 5,
      },
    });
    await prisma.recomendacion.update({ where: { id: r.id }, data: { trasladoId: t.id } });

    // SET NULL y no CASCADE: perder el vinculo es aceptable, perder la
    // recomendacion entera no. Es un hecho que ocurrio.
    await prisma.traslado.delete({ where: { id: t.id } });
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.trasladoId).toBeNull();
  });

  it("una recomendación FALLIDA vuelve a NUEVA al regenerarse", async () => {
    // Un conflicto de concurrencia es transitorio. Dejarla fallida para siempre
    // inutilizaria la accion por un choque de milisegundos.
    const r = await prisma.recomendacion.findFirstOrThrow({ orderBy: { id: "asc" } });
    await prisma.recomendacion.update({ where: { id: r.id }, data: { estado: "FALLIDA" } });

    const resumen = await generarRecomendaciones();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.estado).toBe("NUEVA");
    expect(resumen.reabiertas).toBeGreaterThan(0);
  });

  it("el cierre automático no toca una FALLIDA", async () => {
    // Solo se cierran las NUEVA. Un fallo tiene que seguir viendose.
    const r = await prisma.recomendacion.findFirstOrThrow({ orderBy: { id: "asc" } });
    await prisma.recomendacion.update({ where: { id: r.id }, data: { estado: "FALLIDA" } });
    await prisma.alerta.updateMany({ data: { estado: "NO_APLICA" } });

    await generarRecomendaciones();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.estado).toBe("FALLIDA");
  });
});

describe("regeneración y estados", () => {
  it("no duplica recomendaciones al volver a generar", async () => {
    await detectarTodas();
    const primera = await generarRecomendaciones();
    const total = await prisma.recomendacion.count();

    const segunda = await generarRecomendaciones();
    expect(segunda.nuevas).toBe(0);
    expect(segunda.generadas).toBe(primera.generadas);
    expect(await prisma.recomendacion.count()).toBe(total);
  });

  it("conserva el estado EN_PROCESO al regenerar", async () => {
    await detectarTodas();
    await generarRecomendaciones();
    const r = await prisma.recomendacion.findFirstOrThrow();
    await actualizarEstadoRecomendacion(r.id, "EN_PROCESO");

    await generarRecomendaciones();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.estado).toBe("EN_PROCESO");
  });

  it("vuelve a proponer lo aplicado si el problema no se resolvió", async () => {
    await detectarTodas();
    await generarRecomendaciones();
    const r = await prisma.recomendacion.findFirstOrThrow();
    await actualizarEstadoRecomendacion(r.id, "APLICADA");

    // No se ha movido ni una unidad: la alerta sigue abierta, así que la acción
    // debe reaparecer. Marcarla como hecha no arregla el inventario.
    await generarRecomendaciones();
    const despues = await prisma.recomendacion.findUniqueOrThrow({ where: { id: r.id } });
    expect(despues.estado).toBe("NUEVA");
    expect(despues.aplicadaEn).toBeNull();
  });

  it("rechaza una transición imposible", async () => {
    await detectarTodas();
    await generarRecomendaciones();
    const r = await prisma.recomendacion.findFirstOrThrow();
    await actualizarEstadoRecomendacion(r.id, "APLICADA");
    await expect(actualizarEstadoRecomendacion(r.id, "EN_PROCESO")).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("no toca el inventario: recomendar no es ejecutar", async () => {
    const antes = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    await detectarTodas();
    await generarRecomendaciones();
    const despues = await prisma.inventario.findMany({ orderBy: { id: "asc" } });
    expect(despues.map((i) => [i.id, i.cantidad, i.reservada, i.version])).toEqual(
      antes.map((i) => [i.id, i.cantidad, i.reservada, i.version]),
    );
    // Y tampoco crea movimientos: el ledger es de hechos, no de intenciones.
    expect(await prisma.movimientoInventario.count()).toBe(0);
  });
});

// ── El total real frente al tamaño de la página ───────────────────────────────
//
// ── Por qué esta suite existe ────────────────────────────────────────────────
//
// `total` se medía con `recomendaciones.length`, es decir DESPUÉS del `take`. Con
// el tope de 20 que impone la puerta interna, una sede con sesenta y seis
// recomendaciones abiertas habría dicho 20. Es el mismo defecto que en alertas
// llegó a una persona en forma de "Hay 20 alertas abiertas" cuando había 66; aquí
// no había llegado todavía sólo porque nadie ha preguntado por recomendaciones
// desde la pantalla.
//
// ── Por qué siembra a mano en vez de usar el generador ──────────────────────
//
// Porque hacen falta cantidades EXACTAS —0, 7, 20, 66— para fijar los bordes, y
// cuántas recomendaciones produce `generarRecomendaciones` depende del fixture.
// Lo que se comprueba aquí es el conteo, no la generación.

describe("listarRecomendaciones: el total es del conjunto, no de la página", () => {
  let sede: number;

  /** `n` recomendaciones del tipo y estado dados, con puntuaciones decrecientes. */
  async function sembrar(
    n: number,
    tipo: "TRASLADO" | "REPOSICION" | "LIQUIDAR_STOCK",
    marca: string,
    estado: "NUEVA" | "APLICADA" = "NUEVA",
    puntuacionBase = 1000,
  ) {
    for (let i = 0; i < n; i++) {
      await prisma.recomendacion.create({
        data: {
          clave: `CONTEO-REC-${marca}-${i}`,
          tipo,
          estado,
          prioridad: i + 1,
          puntuacion: puntuacionBase - i,
          sucursalDestinoId: sede,
          cantidadSugerida: 10 + i,
          causaRaiz: `Sembrada para la prueba de conteo, ${i + 1} de ${n}.`,
          accion: "ninguna, es un fixture",
          siNoSeActua: "nada, es un fixture",
          alternativas: "ninguna, es un fixture",
          impactoEstimado: 1000,
          valorEstimado: 500,
          confianza: "MEDIA",
          evidencia: {},
        },
      });
    }
  }

  // La sede se crea aquí y no en un `beforeAll` porque el `beforeEach` del
  // fichero llama a `limpiar()`, que borra todas las sucursales. Un `beforeAll`
  // la crearía una vez y la primera limpieza se la llevaría, dejando un fallo de
  // clave foránea que no apunta a nada.
  beforeEach(async () => {
    const s = await prisma.sucursal.create({
      data: { codigo: "CONTEO-REC-01", nombre: "Sede de conteo" },
    });
    sede = s.id;
  });

  it("0 recomendaciones: total 0 y página vacía", async () => {
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(0);
    expect(r.recomendaciones).toHaveLength(0);
    expect(r.totalCount > r.recomendaciones.length).toBe(false);
  });

  it("7 con límite 20: el total coincide con las filas", async () => {
    await sembrar(7, "TRASLADO", "a");
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(7);
    expect(r.recomendaciones).toHaveLength(7);
    expect(r.totalCount > r.recomendaciones.length).toBe(false);
  });

  it("exactamente 20 con límite 20: lleno NO es cortado", async () => {
    // El borde que importa: 20 filas y total 20 tiene que ser indistinguible de
    // "esto es todo", y 20 filas con total 21 tiene que dejar de serlo.
    await sembrar(20, "TRASLADO", "b");
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(20);
    expect(r.recomendaciones).toHaveLength(20);
    expect(r.totalCount > r.recomendaciones.length).toBe(false);
  });

  it("66 con límite 20: el caso que motiva el arreglo", async () => {
    await sembrar(66, "TRASLADO", "c");
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.totalCount).toBe(66);
    expect(r.recomendaciones).toHaveLength(20);
    expect(r.totalCount > r.recomendaciones.length).toBe(true);
  });

  it("CONTROL POSITIVO: el total difiere de las filas devueltas", async () => {
    // Si alguien volviera a calcular el total desde la página, este caso y el
    // anterior darían lo mismo. Se afirma la diferencia, no sólo el valor.
    await sembrar(66, "TRASLADO", "d");
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(r.recomendaciones.length).toBe(20);
    expect(r.totalCount).not.toBe(r.recomendaciones.length);
    expect(r.totalCount).toBeGreaterThan(r.recomendaciones.length);
  });

  it("el filtro `tipo` acota el conteo igual que las filas", async () => {
    await sembrar(30, "TRASLADO", "e");
    await sembrar(12, "REPOSICION", "f");

    const traslados = await listarRecomendaciones({
      sucursalId: sede, soloAbiertas: true, tipo: "TRASLADO", limite: 20,
    });
    const reposiciones = await listarRecomendaciones({
      sucursalId: sede, soloAbiertas: true, tipo: "REPOSICION", limite: 20,
    });
    const todas = await listarRecomendaciones({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });

    expect(traslados.totalCount).toBe(30);
    expect(reposiciones.totalCount).toBe(12);
    expect(todas.totalCount).toBe(42);
    // CONTROL POSITIVO del filtro: si el `where` no llegara al count, los tres
    // darían 42 y la comprobación de valores pasaría igual.
    expect(traslados.totalCount).not.toBe(todas.totalCount);
    expect(reposiciones.totalCount).not.toBe(todas.totalCount);
    expect(traslados.recomendaciones.every((x) => x.tipo === "TRASLADO")).toBe(true);
    expect(reposiciones.recomendaciones.every((x) => x.tipo === "REPOSICION")).toBe(true);
  });

  it("`soloAbiertas` excluye las cerradas del conteo, no sólo de las filas", async () => {
    await sembrar(9, "TRASLADO", "g", "NUEVA");
    await sembrar(5, "TRASLADO", "h", "APLICADA");

    const abiertas = await listarRecomendaciones({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    const sinFiltro = await listarRecomendaciones({ sucursalId: sede, limite: 20 });

    expect(abiertas.totalCount).toBe(9);
    expect(sinFiltro.totalCount).toBe(14);
    expect(
      abiertas.recomendaciones.every((x) => x.estado === "NUEVA" || x.estado === "EN_PROCESO"),
    ).toBe(true);
  });

  it("el orden se conserva: puntuación desc, y desempate por id asc", async () => {
    // Dos pares con la MISMA puntuacion, para que el desempate quede afirmado y
    // no supuesto: sin el `{id: "asc"}` el orden entre iguales lo decide
    // Postgres y la prueba parpadearía.
    await sembrar(2, "TRASLADO", "i", "NUEVA", 500);
    await sembrar(2, "REPOSICION", "j", "NUEVA", 500);

    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    const puntos = r.recomendaciones.map((x) => x.puntuacion);
    for (let i = 1; i < puntos.length; i++) {
      expect(puntos[i - 1]).toBeGreaterThanOrEqual(puntos[i]);
    }
    // Entre las que empatan a 500, los id van en ascendente.
    const empatadas = r.recomendaciones.filter((x) => x.puntuacion === 500).map((x) => x.id);
    expect(empatadas).toEqual([...empatadas].sort((a, b) => a - b));
    expect(empatadas.length).toBeGreaterThan(1);
  });

  it("el conteo no cruza organizaciones", async () => {
    await sembrar(66, "TRASLADO", "k");

    // Desde otra organización, la misma sucursalId no devuelve nada y, sobre
    // todo, no devuelve CUÁNTAS hay: un conteo que atravesara el inquilino sería
    // una fuga aunque las filas no salieran.
    const ajena = await conTenant(ORG_B, () =>
      listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 }),
    );
    expect(ajena.totalCount).toBe(0);
    expect(ajena.recomendaciones).toHaveLength(0);

    // CONTROL POSITIVO: en la propia sí están.
    const propia = await listarRecomendaciones({
      sucursalId: sede, soloAbiertas: true, limite: 20,
    });
    expect(propia.totalCount).toBe(66);
  });

  it("`recomendaciones` sigue siendo un array con las filas de la página", async () => {
    await sembrar(66, "TRASLADO", "l");
    const r = await listarRecomendaciones({ sucursalId: sede, soloAbiertas: true, limite: 20 });
    expect(Array.isArray(r.recomendaciones)).toBe(true);
    expect(r.recomendaciones).toHaveLength(20);
    // Los campos de negocio siguen ahí: cambia la envoltura, no la fila.
    expect(r.recomendaciones[0]).toHaveProperty("causaRaiz");
    expect(r.recomendaciones[0]).toHaveProperty("accion");
  });
});
