import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "express";
import {
  aprobarTrasladoController,
  listarPendientesController,
} from "../src/controllers/traslados.controller";
import {
  requireAuth,
  requireRole,
  type AuthRequest,
} from "../src/middlewares/auth.middleware";
import { signToken } from "../src/utils/auth";
import { AppError } from "../src/utils/errors";
import { prisma } from "../src/utils/prisma";

// ── Por qué estas pruebas no levantan un servidor ────────────────────────────
//
// El proyecto no tiene `supertest` y añadir una dependencia no entra en lo
// autorizado para este bloque. Lo que se puede verificar sin ella es
// exactamente lo que decide el resultado: el middleware produce el 401 y el
// 403, y el controlador produce el 200, el 400, el 404 y el 409 y saca la
// identidad de la sesión.
//
// El camino HTTP completo —que las rutas estén montadas donde toca y que el
// `errorHandler` traduzca los AppError— se verifica con la API levantada en la
// fase siguiente, contra el ensayo.

/** Recoge lo que el controlador responde, sin Express de por medio. */
function respuestaFalsa() {
  const capturado: { status: number; cuerpo: unknown } = { status: 200, cuerpo: null };
  const res = {
    status(n: number) {
      capturado.status = n;
      return this;
    },
    json(b: unknown) {
      capturado.cuerpo = b;
      return this;
    },
  } as unknown as Response;
  return { res, capturado };
}

/** Ejecuta un handler y devuelve el error que pasó a `next`, si hubo. */
async function correr(
  handler: (req: AuthRequest, res: Response, next: (e?: unknown) => void) => unknown,
  req: Partial<AuthRequest>,
) {
  const { res, capturado } = respuestaFalsa();
  let error: unknown = null;
  await handler(req as AuthRequest, res, (e?: unknown) => {
    error = e ?? null;
  });
  return { error: error as AppError | null, ...capturado };
}

/**
 * Sesión del administrador. `userId` se rellena en `beforeEach` con la cuenta
 * que se crea de verdad: la auditoría enlaza con `Usuario`, y un id inventado
 * probaría un camino que en producción no ocurre.
 */
const ADMIN = {
  userId: 0,
  email: "admin@ejemplo.invalid",
  rol: "ADMIN",
  sucursalId: null, organizationId: "org-pruebas",
};
const OPERARIO = { ...ADMIN, userId: 2, email: "operario@ejemplo.invalid", rol: "VENDEDOR" };

let sedeOrigen: number;
let sedeDestino: number;
let producto: number;
let trasladoPendiente: number;
let trasladoCompletado: number;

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

  // La cuenta que firma. El rol se reutiliza si ya existe: `Rol` no es parte
  // del dataset comercial y otras pruebas pueden haberlo creado.
  const rol = await prisma.rol.upsert({
    where: { nombre: "ADMIN" },
    update: {},
    create: { nombre: "ADMIN" },
  });
  const cuenta = await prisma.usuario.create({
    data: {
      email: "admin@ejemplo.invalid",
      passwordHash: "no-es-una-contrasena-real",
      rolId: rol.id,
    },
  });
  ADMIN.userId = cuenta.id;

  const o = await prisma.sucursal.create({ data: { codigo: "CTL-O", nombre: "Origen" } });
  const d = await prisma.sucursal.create({ data: { codigo: "CTL-D", nombre: "Destino" } });
  sedeOrigen = o.id;
  sedeDestino = d.id;

  const p = await prisma.producto.create({
    data: { sku: "CTL-P1", nombre: "Producto", precio: 20_000, costo: 12_000 },
  });
  producto = p.id;

  // Origen con excedente entero: no vende nada.
  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeOrigen, cantidad: 500 },
  });
  await prisma.inventario.create({
    data: { productoId: producto, sucursalId: sedeDestino, cantidad: 2 },
  });

  const pend = await prisma.traslado.create({
    data: {
      estado: "PENDIENTE_APROBACION",
      requiereAprobacion: true,
      sucursalOrigenId: sedeOrigen,
      sucursalDestinoId: sedeDestino,
      productoId: producto,
      cantidad: 30,
      valorEstimado: 30 * 12_000,
    },
  });
  trasladoPendiente = pend.id;

  // Su recomendación, que es de donde el servicio saca qué mover.
  await prisma.recomendacion.create({
    data: {
      clave: `TRASLADO:${producto}:${sedeOrigen}:${sedeDestino}`,
      tipo: "TRASLADO",
      estado: "EN_PROCESO",
      prioridad: 1,
      puntuacion: 500,
      productoId: producto,
      sucursalOrigenId: sedeOrigen,
      sucursalDestinoId: sedeDestino,
      cantidadSugerida: 30,
      valorEstimado: 30 * 12_000,
      causaRaiz: "Fixture: falta stock en la sede de destino y sobra en la de origen.",
      accion: "Trasladar unidades entre sedes.",
      siNoSeActua: "Se mantiene el quiebre y se pierden ventas en la sede de destino.",
      alternativas: "Comprar al proveedor en vez de trasladar.",
      impactoEstimado: 100_000,
      confianza: "ALTA",
      evidencia: {},
      trasladoId: pend.id,
    },
  });

  const hecho = await prisma.traslado.create({
    data: {
      estado: "COMPLETADO",
      sucursalOrigenId: sedeOrigen,
      sucursalDestinoId: sedeDestino,
      productoId: producto,
      cantidad: 5,
      valorEstimado: 5 * 12_000,
    },
  });
  trasladoCompletado = hecho.id;
});

describe("quién puede entrar", () => {
  it("sin cabecera de autorización responde 401", async () => {
    const { error } = await correr(requireAuth, { headers: {} });
    expect(error).toBeInstanceOf(AppError);
    expect(error!.statusCode).toBe(401);
  });

  it("con un token que no es nuestro responde 401", async () => {
    const { error } = await correr(requireAuth, {
      headers: { authorization: "Bearer esto.no.es.un.token" },
    });
    expect(error!.statusCode).toBe(401);
  });

  it("con un token válido deja pasar y adjunta al usuario", async () => {
    const req: Partial<AuthRequest> = {
      headers: { authorization: `Bearer ${signToken(ADMIN)}` },
    };
    const { error } = await correr(requireAuth, req);
    expect(error).toBeNull();
    expect(req.user?.rol).toBe("ADMIN");
  });

  it("un rol que no es ADMIN responde 403", async () => {
    const { error } = await correr(requireRole("ADMIN"), { user: OPERARIO });
    expect(error!.statusCode).toBe(403);
  });

  it("ADMIN pasa el control de rol", async () => {
    const { error } = await correr(requireRole("ADMIN"), { user: ADMIN });
    expect(error).toBeNull();
  });
});

describe("aprobar un traslado", () => {
  it("lo ejecuta y devuelve el documento completado", async () => {
    const { error, cuerpo } = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: ADMIN,
    });

    expect(error).toBeNull();
    const c = cuerpo as { traslado: { estado: string; requiereAprobacion: boolean } };
    expect(c.traslado.estado).toBe("COMPLETADO");
    expect(c.traslado.requiereAprobacion).toBe(false);

    // Y las unidades se movieron de verdad.
    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBe(470);
  });

  it("firma con el correo de la sesión, no con lo que venga en el cuerpo", async () => {
    // Es la razón de ser de este control: si la identidad viniera del body,
    // cualquiera podría firmar como otro y la auditoría documentaría una
    // mentira con toda formalidad.
    await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: ADMIN,
      body: { actorEmail: "otro@ejemplo.invalid" },
    });

    const registro = await prisma.auditoriaEjecucion.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(registro.actorEmail).toBe(ADMIN.email);
    expect(registro.actorId).toBe(ADMIN.userId);
    expect(registro.modo).toBe("REAL");
  });

  it("con un id que no existe responde 404", async () => {
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: "999999" },
      user: ADMIN,
    });
    expect(error!.statusCode).toBe(404);
  });

  it("con un id que no es un número responde 400", async () => {
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: "no-soy-un-id" },
      user: ADMIN,
    });
    expect(error!.statusCode).toBe(400);
  });

  it("con un traslado que ya no espera firma responde 409", async () => {
    // 409 y no 400: la petición está bien formada, lo que falla es el estado
    // del recurso. Es la misma distinción que usa el resto del proyecto.
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoCompletado) },
      user: ADMIN,
    });
    expect(error!.statusCode).toBe(409);
    expect(error!.message).toMatch(/no está esperando aprobación/);
  });

  it("sin usuario en la petición responde 401", async () => {
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
    });
    expect(error!.statusCode).toBe(401);
  });

  it("con un correo vacío en el token responde 401 y no mueve nada", async () => {
    // Un token válido pero sin correo dejaría una auditoría sin responsable.
    const antes = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: { ...ADMIN, email: "   " },
    });
    expect(error!.statusCode).toBe(401);
    const despues = await prisma.inventario.aggregate({ _sum: { cantidad: true } });
    expect(despues._sum.cantidad).toBe(antes._sum.cantidad);
  });

  it("registra la firma aunque la cuenta ya no exista", async () => {
    // El caso que destapó la clave foránea: un token válido de alguien a quien
    // dieron de baja después. La corrida no puede caerse por eso —sería
    // quedarse sin registrar precisamente lo que más falta hace documentar—,
    // así que se guarda el correo y el id queda en nulo, que es exactamente
    // para lo que `actorEmail` es un snapshot.
    const { error } = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: { ...ADMIN, userId: 999_999 },
    });

    expect(error).toBeNull();
    const registro = await prisma.auditoriaEjecucion.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(registro.actorId).toBeNull();
    expect(registro.actorEmail).toBe(ADMIN.email);
  });

  it("no se puede aprobar dos veces", async () => {
    await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: ADMIN,
    });
    const segunda = await correr(aprobarTrasladoController, {
      params: { id: String(trasladoPendiente) },
      user: ADMIN,
    });
    expect(segunda.error!.statusCode).toBe(409);
    // Y las unidades se movieron una sola vez.
    const origen = await prisma.inventario.findFirstOrThrow({
      where: { productoId: producto, sucursalId: sedeOrigen },
    });
    expect(origen.cantidad).toBe(470);
  });
});

describe("listar lo que espera firma", () => {
  it("devuelve solo los pendientes, con su total", async () => {
    const { error, cuerpo } = await correr(listarPendientesController, {
      user: ADMIN,
      query: {},
    });
    expect(error).toBeNull();
    const c = cuerpo as { total: number; data: { id: number; estado: string }[] };
    expect(c.total).toBe(1);
    expect(c.data[0].id).toBe(trasladoPendiente);
    expect(c.data.every((t) => t.estado === "PENDIENTE_APROBACION")).toBe(true);
  });

  it("rechaza un límite que no es un entero positivo", async () => {
    const { error } = await correr(listarPendientesController, {
      user: ADMIN,
      query: { limite: "-3" },
    });
    expect(error!.statusCode).toBe(400);
  });

  it("no devuelve nada cuando ya no queda nada por firmar", async () => {
    await prisma.traslado.updateMany({
      where: { estado: "PENDIENTE_APROBACION" },
      data: { estado: "COMPLETADO", requiereAprobacion: false },
    });
    const { cuerpo } = await correr(listarPendientesController, { user: ADMIN, query: {} });
    expect((cuerpo as { total: number }).total).toBe(0);
  });
});
