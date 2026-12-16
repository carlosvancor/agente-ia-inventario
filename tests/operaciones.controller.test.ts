import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "express";
import {
  simularTraslados,
  ejecutarTraslados,
  simularReposicion,
  ejecutarReposicion,
} from "../src/controllers/operaciones.controller";
import {
  listarEjecucionesController,
  obtenerEjecucionController,
} from "../src/controllers/auditoria.controller";
import type { AuthRequest } from "../src/middlewares/auth.middleware";
import { LIMITES_OPERATIVOS } from "../src/services/lib/limites";
import { CLAVES_PROHIBIDAS } from "../src/services/lib/actor";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";

// La frontera operativa. Lo que se verifica aquí no es el formato de la
// respuesta: es que el cliente no pueda decidir quién es ni con qué topes
// corre, y que simular no toque nada de negocio.

/** Recoge lo que el controlador responde, sin Express de por medio. */
function respuestaFalsa() {
  const capturado: { status: number; cuerpo: any } = { status: 200, cuerpo: null };
  const res = {
    status(n: number) { capturado.status = n; return this; },
    json(b: unknown) { capturado.cuerpo = b; return this; },
  } as unknown as Response;
  return { res, capturado };
}

async function correr(
  handler: (req: AuthRequest, res: Response, next: (e?: unknown) => void) => unknown,
  req: Partial<AuthRequest>,
) {
  const { res, capturado } = respuestaFalsa();
  let error: unknown = null;
  await handler(req as AuthRequest, res, (e?: unknown) => { error = e ?? null; });
  return { error: error as AppError | null, ...capturado };
}

const ADMIN = { userId: 0, email: "admin@ejemplo.invalid", rol: "ADMIN", sucursalId: null , organizationId: "org-pruebas"};

let sedeOrigen: number;
let sedeDestino: number;
let producto: number;

/** Foto de todo lo que una simulación no puede tocar. */
async function foto() {
  const [inventario, movimientos, traslados, recomendaciones, alertas, ordenes, unidades] =
    await Promise.all([
      prisma.inventario.count(),
      prisma.movimientoInventario.count(),
      prisma.traslado.count(),
      prisma.recomendacion.count({ where: { estado: "NUEVA" } }),
      prisma.alerta.count({ where: { estado: "NUEVA" } }),
      prisma.ordenCompra.count(),
      prisma.inventario.aggregate({ _sum: { cantidad: true } }),
    ]);
  return {
    inventario, movimientos, traslados, recomendaciones, alertas, ordenes,
    unidades: unidades._sum.cantidad ?? 0,
  };
}

async function limpiar() {
  await prisma.auditoriaEjecucion.deleteMany();
  await prisma.usuario.deleteMany({ where: { email: { endsWith: "@ejemplo.invalid" } } });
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

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();

  const rol = await prisma.rol.upsert({
    where: { nombre: "ADMIN" }, update: {}, create: { nombre: "ADMIN" },
  });
  const cuenta = await prisma.usuario.create({
    data: { email: ADMIN.email, passwordHash: "no-es-una-contrasena-real", rolId: rol.id },
  });
  ADMIN.userId = cuenta.id;

  const o = await prisma.sucursal.create({ data: { codigo: "OPS-O", nombre: "Origen" } });
  const d = await prisma.sucursal.create({ data: { codigo: "OPS-D", nombre: "Destino" } });
  sedeOrigen = o.id;
  sedeDestino = d.id;

  const p = await prisma.producto.create({
    data: { sku: "OPS-P1", nombre: "Producto", precio: 20_000, costo: 12_000 },
  });
  producto = p.id;

  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeOrigen, cantidad: 500 },
  });
  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeDestino, cantidad: 2 },
  });

  // Recomendación lista para ejecutar, con su alerta.
  const alerta = await prisma.alerta.create({
    data: {
      clave: `STOCK_CRITICO:${producto}:${sedeDestino}`,
      tipo: "STOCK_CRITICO",
      severidad: "ALTA",
      productoId: producto,
      sucursalId: sedeDestino,
      causaRaiz: "Fixture: la sede de destino se queda sin unidades disponibles.",
      accionSugerida: "Reponer unidades en la sede de destino.",
      impactoEstimado: 100_000,
      unidadesAfectadas: 20,
      evidencia: { disponible: 1 },
    },
  });
  await prisma.recomendacion.create({
    data: {
      clave: `TRASLADO:${producto}:${sedeOrigen}:${sedeDestino}`,
      tipo: "TRASLADO",
      prioridad: 1,
      puntuacion: 1_000,
      productoId: producto,
      sucursalOrigenId: sedeOrigen,
      sucursalDestinoId: sedeDestino,
      cantidadSugerida: 20,
      valorEstimado: 20 * 12_000,
      causaRaiz: "Fixture: falta stock en la sede de destino y sobra en la de origen.",
      accion: "Trasladar unidades entre sedes.",
      siNoSeActua: "Se mantiene el quiebre y se pierden ventas.",
      alternativas: "Comprar al proveedor en vez de trasladar.",
      impactoEstimado: 100_000,
      confianza: "ALTA",
      evidencia: { origen: { excedente: 200 } },
      alertaId: alerta.id,
    },
  });
});

describe("nadie decide quién es ni con qué topes corre", () => {
  const handlers = [
    ["simular traslados", simularTraslados],
    ["ejecutar traslados", ejecutarTraslados],
    ["simular reposición", simularReposicion],
    ["ejecutar reposición", ejecutarReposicion],
  ] as const;

  it("sin usuario en la petición responde 401", async () => {
    for (const [nombre, handler] of handlers) {
      const { error } = await correr(handler, { body: {}, query: {} });
      expect(error, nombre).not.toBeNull();
      expect(error!.statusCode, nombre).toBe(401);
    }
  });

  it("con el correo vacío en el token responde 401", async () => {
    for (const [nombre, handler] of handlers) {
      const { error } = await correr(handler, {
        user: { ...ADMIN, email: "   " }, body: {}, query: {},
      });
      expect(error!.statusCode, nombre).toBe(401);
    }
  });

  it("rechaza cualquier clave de identidad o de límites en el cuerpo", async () => {
    for (const clave of CLAVES_PROHIBIDAS) {
      const { error } = await correr(simularTraslados, {
        user: ADMIN, body: { [clave]: "loquesea" }, query: {},
      });
      expect(error, clave).not.toBeNull();
      expect(error!.statusCode, clave).toBe(400);
      expect(error!.message, clave).toContain(clave);
    }
  });

  it("las rechaza también en la query", async () => {
    const { error } = await correr(ejecutarTraslados, {
      user: ADMIN, body: {}, query: { maxValorPorTraslado: "999999999" },
    });
    expect(error!.statusCode).toBe(400);
    expect(error!.message).toContain("maxValorPorTraslado");
  });

  it("un intento de aflojar el tope no mueve nada", async () => {
    const antes = await foto();
    await correr(ejecutarTraslados, {
      user: ADMIN,
      body: { limites: { maxValorPorTraslado: 999_999_999 } },
      query: {},
    });
    expect(await foto()).toEqual(antes);
  });

  it("devuelve los límites que de verdad aplicó", async () => {
    const { cuerpo } = await correr(simularTraslados, { user: ADMIN, body: {}, query: {} });
    expect(cuerpo.limitesAplicados).toEqual(LIMITES_OPERATIVOS);
  });

  it("la política de límites no se puede modificar", async () => {
    // Congelada. Sin esto, un módulo cualquiera podría desactivar la aprobación
    // manual de todo el sistema con una línea.
    expect(Object.isFrozen(LIMITES_OPERATIVOS)).toBe(true);
  });
});

describe("simular no toca nada de negocio", () => {
  it("traslados: ni inventario, ni ledger, ni documentos, ni recomendaciones", async () => {
    const antes = await foto();
    const { error, cuerpo } = await correr(simularTraslados, {
      user: ADMIN, body: {}, query: {},
    });

    expect(error).toBeNull();
    expect(cuerpo.modo).toBe("SIMULACION");
    expect(cuerpo.traslados).toBeGreaterThan(0); // sí dice qué habría hecho
    expect(await foto()).toEqual(antes); // y no hizo nada
  });

  it("reposición: no crea órdenes ni cambia recomendaciones", async () => {
    const antes = await foto();
    const { error } = await correr(simularReposicion, { user: ADMIN, body: {}, query: {} });
    expect(error).toBeNull();
    expect(await foto()).toEqual(antes);
  });

  it("lo único que persiste es el registro de auditoría, en modo SIMULACION", async () => {
    await correr(simularTraslados, { user: ADMIN, body: {}, query: {} });
    const reg = await prisma.auditoriaEjecucion.findFirstOrThrow({ orderBy: { id: "desc" } });
    expect(reg.modo).toBe("SIMULACION");
    expect(reg.fechaFin).not.toBeNull(); // cerrada
    expect(reg.actorEmail).toBe(ADMIN.email);
  });

  it("informa de lo que habría pasado, sin filas de negocio", async () => {
    const { cuerpo } = await correr(simularTraslados, { user: ADMIN, body: {}, query: {} });
    expect(cuerpo).toHaveProperty("auditoriaId");
    expect(cuerpo).toHaveProperty("candidatos");
    expect(cuerpo).toHaveProperty("unidades");
    expect(cuerpo).toHaveProperty("valorEstimado");
    expect(cuerpo).toHaveProperty("advertencias");
    expect(cuerpo).toHaveProperty("requierenAprobacion");
    // El detalle solo lleva motivo e id de recomendación, no producto ni sede.
    for (const o of cuerpo.omisiones) {
      expect(Object.keys(o).sort()).toEqual(["motivo", "recomendacionId"]);
    }
  });
});

describe("ejecutar sí mueve, con los topes del servidor", () => {
  it("mueve las unidades y lo registra como REAL", async () => {
    const antes = await foto();
    const { error, cuerpo } = await correr(ejecutarTraslados, {
      user: ADMIN, body: {}, query: {},
    });

    expect(error).toBeNull();
    expect(cuerpo.modo).toBe("REAL");
    expect(cuerpo.traslados).toBe(1);

    const despues = await foto();
    expect(despues.traslados).toBe(antes.traslados + 1);
    // Un traslado no crea ni destruye unidades.
    expect(despues.unidades).toBe(antes.unidades);
    expect(despues.movimientos).toBe(antes.movimientos + 2);

    const reg = await prisma.auditoriaEjecucion.findFirstOrThrow({ orderBy: { id: "desc" } });
    expect(reg.modo).toBe("REAL");
    expect(reg.actorEmail).toBe(ADMIN.email);
    expect(reg.actorId).toBe(ADMIN.userId);
    expect(reg.trasladosEjecutados).toBe(1);
  });

  it("lo que supera el máximo por traslado queda esperando firma", async () => {
    // 900 unidades × 12.000 = 10.800.000, por encima de los diez millones.
    await prisma.recomendacion.updateMany({
      where: { tipo: "TRASLADO" },
      data: { cantidadSugerida: 900, valorEstimado: 900 * 12_000 },
    });
    const antes = await foto();

    const { cuerpo } = await correr(ejecutarTraslados, { user: ADMIN, body: {}, query: {} });

    expect(cuerpo.traslados).toBe(0);
    expect(cuerpo.requierenAprobacion).toBe(1);
    // No se movió ni una unidad.
    expect((await foto()).unidades).toBe(antes.unidades);
    const doc = await prisma.traslado.findFirstOrThrow();
    expect(doc.estado).toBe("PENDIENTE_APROBACION");
    expect(doc.requiereAprobacion).toBe(true);
  });

  it("la reposición emite órdenes y no recibe la mercancía", async () => {
    const prov = await prisma.proveedor.create({ data: { nombre: "Proveedor" } });
    await prisma.ordenCompra.create({
      data: {
        proveedorId: prov.id, sucursalId: sedeDestino, estado: "RECIBIDA", total: 100,
        detalles: { create: [{ productoId: producto, cantidad: 10, costoUnitario: 10_000 }] },
      },
    });
    await prisma.recomendacion.updateMany({
      where: { tipo: "TRASLADO" },
      data: { tipo: "REPOSICION", sucursalOrigenId: null },
    });

    const antes = await foto();
    const { cuerpo } = await correr(ejecutarReposicion, { user: ADMIN, body: {}, query: {} });

    expect(cuerpo.ordenes).toBe(1);
    const despues = await foto();
    expect(despues.ordenes).toBe(antes.ordenes + 1);
    // Comprar no toca el stock: la mercancía no ha llegado.
    expect(despues.unidades).toBe(antes.unidades);
    expect(despues.movimientos).toBe(antes.movimientos);
  });
});

describe("el tope de la corrida", () => {
  /**
   * Siete traslados de nueve millones: 63 M en total.
   *
   * Cada uno cabe holgadamente bajo el máximo unitario de diez millones, así que
   * ninguno pasa por aprobación. Lo que se comprueba es el otro tope, el de la
   * corrida entera: en cuanto el siguiente no cabe en los cincuenta millones, la
   * corrida se detiene. No ejecuta "casi todo y luego avisa".
   */
  beforeEach(async () => {
    await prisma.recomendacion.deleteMany();
    for (let i = 0; i < 7; i++) {
      const sede = await prisma.sucursal.create({
        data: { codigo: `OPS-T${i}`, nombre: `Destino ${i}` },
      });
      await prisma.inventario.create({
        data: { productoId: producto, sucursalId: sede.id, cantidad: 1 },
      });
      // 750 unidades × 12.000 de costo = 9.000.000 por traslado.
      await prisma.inventario.updateMany({
        where: { productoId: producto, sucursalId: sedeOrigen },
        data: { cantidad: 100_000 },
      });
      await prisma.recomendacion.create({
        data: {
          clave: `TRASLADO:${producto}:${sedeOrigen}:${sede.id}`,
          tipo: "TRASLADO",
          prioridad: 1,
          puntuacion: 1_000 - i,
          productoId: producto,
          sucursalOrigenId: sedeOrigen,
          sucursalDestinoId: sede.id,
          cantidadSugerida: 750,
          valorEstimado: 9_000_000,
          causaRaiz: "Fixture: siete traslados que juntos superan el tope de corrida.",
          accion: "Trasladar unidades entre sedes.",
          siNoSeActua: "Se mantiene el quiebre y se pierden ventas.",
          alternativas: "Comprar al proveedor en vez de trasladar.",
          impactoEstimado: 100_000,
          confianza: "ALTA",
          evidencia: {},
        },
      });
    }
  });

  it("se detiene antes de pasarse de cincuenta millones", async () => {
    const { cuerpo } = await correr(ejecutarTraslados, { user: ADMIN, body: {}, query: {} });

    expect(cuerpo.valorEstimado).toBeLessThanOrEqual(LIMITES_OPERATIVOS.maxValorTotalMovido);
    // Cinco de nueve millones son 45 M; el sexto se pasaría.
    expect(cuerpo.traslados).toBe(5);
    expect(cuerpo.valorEstimado).toBe(45_000_000);
  });

  it("deja constancia de por qué paró", async () => {
    const { cuerpo } = await correr(ejecutarTraslados, { user: ADMIN, body: {}, query: {} });
    const tope = cuerpo.advertencias.filter((a: any) => a.tipo === "TOPE_DE_CORRIDA");
    expect(tope.length).toBeGreaterThan(0);
  });

  it("el cuerpo de la petición no puede subir el tope", async () => {
    // Y ni siquiera llega a intentarlo: la petición se rechaza antes.
    const { error } = await correr(ejecutarTraslados, {
      user: ADMIN,
      body: { maxValorTotalMovido: 999_000_000 },
      query: {},
    });
    expect(error!.statusCode).toBe(400);
    expect(await prisma.traslado.count()).toBe(0);
  });
});

describe("consulta del registro", () => {
  beforeEach(async () => {
    // Tres corridas para poder paginar.
    await correr(simularTraslados, { user: ADMIN, body: {}, query: {} });
    await correr(simularReposicion, { user: ADMIN, body: {}, query: {} });
    await correr(ejecutarTraslados, { user: ADMIN, body: {}, query: {} });
  });

  it("pagina con los valores por defecto", async () => {
    const { error, cuerpo } = await correr(listarEjecucionesController, {
      user: ADMIN, query: {},
    });
    expect(error).toBeNull();
    expect(cuerpo.page).toBe(1);
    expect(cuerpo.pageSize).toBe(20);
    expect(cuerpo.total).toBe(3);
    expect(cuerpo.data).toHaveLength(3);
  });

  it("respeta page y pageSize", async () => {
    const p1 = await correr(listarEjecucionesController, {
      user: ADMIN, query: { page: "1", pageSize: "2" },
    });
    const p2 = await correr(listarEjecucionesController, {
      user: ADMIN, query: { page: "2", pageSize: "2" },
    });
    expect(p1.cuerpo.data).toHaveLength(2);
    expect(p2.cuerpo.data).toHaveLength(1);
    expect(p1.cuerpo.totalPaginas).toBe(2);
    // Sin solaparse.
    const ids = [...p1.cuerpo.data, ...p2.cuerpo.data].map((x: any) => x.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("rechaza pageSize por encima de 100 en vez de recortarlo en silencio", async () => {
    // Recortar sin avisar haría que quien pide 500 crea que vio todo el tramo.
    const { error } = await correr(listarEjecucionesController, {
      user: ADMIN, query: { pageSize: "500" },
    });
    expect(error!.statusCode).toBe(400);
    expect(error!.message).toContain("100");
  });

  it("filtra por modo y por estado", async () => {
    const sim = await correr(listarEjecucionesController, {
      user: ADMIN, query: { modo: "SIMULACION" },
    });
    expect(sim.cuerpo.total).toBe(2);
    expect(sim.cuerpo.data.every((x: any) => x.modo === "SIMULACION")).toBe(true);

    const ok = await correr(listarEjecucionesController, {
      user: ADMIN, query: { estado: "EXITOSO" },
    });
    expect(ok.cuerpo.data.every((x: any) => x.estado === "EXITOSO")).toBe(true);
  });

  it("filtra por actor y por fechas", async () => {
    const porActor = await correr(listarEjecucionesController, {
      user: ADMIN, query: { actorId: String(ADMIN.userId) },
    });
    expect(porActor.cuerpo.total).toBe(3);

    const futuro = await correr(listarEjecucionesController, {
      user: ADMIN, query: { desde: "2030-01-01" },
    });
    expect(futuro.cuerpo.total).toBe(0);
  });

  it("rechaza filtros inválidos", async () => {
    const casos: [string, Record<string, string>][] = [
      ["modo", { modo: "INVENTADO" }],
      ["estado", { estado: "REGULAR" }],
      ["page", { page: "cero" }],
      ["page", { page: "0" }],
      ["desde", { desde: "no-es-fecha" }],
    ];
    for (const [etiqueta, query] of casos) {
      const { error } = await correr(listarEjecucionesController, { user: ADMIN, query });
      expect(error, etiqueta).not.toBeNull();
      expect(error!.statusCode, etiqueta).toBe(400);
    }
  });

  it("rechaza un rango de fechas invertido", async () => {
    const { error } = await correr(listarEjecucionesController, {
      user: ADMIN, query: { desde: "2026-06-01", hasta: "2026-01-01" },
    });
    expect(error!.statusCode).toBe(400);
  });

  it("da el detalle de una corrida y 404 de la que no existe", async () => {
    const alguna = await prisma.auditoriaEjecucion.findFirstOrThrow();
    const ok = await correr(obtenerEjecucionController, {
      user: ADMIN, params: { id: String(alguna.id) },
    });
    expect(ok.error).toBeNull();
    expect(ok.cuerpo.data.id).toBe(alguna.id);
    expect(ok.cuerpo.data).toHaveProperty("duracionSegundos");

    const no = await correr(obtenerEjecucionController, {
      user: ADMIN, params: { id: "999999" },
    });
    expect(no.error!.statusCode).toBe(404);
  });

  it("el detalle no expone más columnas de las que tiene la tabla", async () => {
    const alguna = await prisma.auditoriaEjecucion.findFirstOrThrow();
    const { cuerpo } = await correr(obtenerEjecucionController, {
      user: ADMIN, params: { id: String(alguna.id) },
    });
    // Nada de tokens, credenciales ni datos personales: solo la fila y su
    // duración calculada.
    const esperadas = [...Object.keys(alguna), "duracionSegundos"].sort();
    expect(Object.keys(cuerpo.data).sort()).toEqual(esperadas);
  });
});

describe("cuenta dada de baja", () => {
  it("registra la corrida conservando el correo, sin romper por clave foránea", async () => {
    const { error } = await correr(simularTraslados, {
      user: { ...ADMIN, userId: 999_999 }, body: {}, query: {},
    });
    expect(error).toBeNull();
    const reg = await prisma.auditoriaEjecucion.findFirstOrThrow({ orderBy: { id: "desc" } });
    expect(reg.actorId).toBeNull();
    expect(reg.actorEmail).toBe(ADMIN.email);
  });
});
