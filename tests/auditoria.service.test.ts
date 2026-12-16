import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  iniciarEjecucion,
  finalizarEjecucion,
  listarEjecuciones,
  obtenerEjecucion,
  estadoSegunResultado,
  ACTOR_SISTEMA,
} from "../src/services/auditoria.service";
import { prisma } from "../src/utils/prisma";

// Integración contra la BD real: lo que hay que verificar son los CHECK de la
// tabla y el comportamiento de la fila abierta, y ambas cosas son de la base.
//
// Los correos de este fichero son inventados y de un dominio de ejemplo: un
// registro de auditoría guarda identidades, y las de prueba no pueden parecerse
// a las de nadie.

const EMAIL_A = "auditor-a@ejemplo.invalid";
const EMAIL_B = "auditor-b@ejemplo.invalid";

let usuarioId: number;

async function limpiar() {
  await prisma.auditoriaEjecucion.deleteMany();
  await prisma.usuario.deleteMany({ where: { email: { endsWith: "@ejemplo.invalid" } } });
  await prisma.rol.deleteMany({ where: { nombre: "AUD-PRUEBA" } });
}

beforeAll(limpiar);

afterAll(limpiar);

beforeEach(async () => {
  await limpiar();
  const rol = await prisma.rol.create({ data: { nombre: "AUD-PRUEBA" } });
  const u = await prisma.usuario.create({
    data: { email: EMAIL_A, passwordHash: "no-es-un-hash-real", rolId: rol.id },
  });
  usuarioId = u.id;
});

describe("apertura y cierre", () => {
  it("abre la fila antes de ejecutar, con fechaFin nula", async () => {
    // Es la garantía que hace útil el registro: si el proceso muere a mitad, la
    // fila abierta es la señal de que algo no terminó. Escribiendo solo al
    // final, la corrida sobre la que hay que preguntar no dejaría rastro.
    const id = await iniciarEjecucion("REAL", { actorId: usuarioId, actorEmail: EMAIL_A });
    const fila = await obtenerEjecucion(id);
    expect(fila.fechaFin).toBeNull();
    expect(fila.estado).toBe("EXITOSO");
    expect(fila.duracionSegundos).toBeNull();
  });

  it("cierra con los conteos y calcula la duración", async () => {
    const id = await iniciarEjecucion("REAL", { actorId: usuarioId, actorEmail: EMAIL_A });
    await finalizarEjecucion(id, {
      estado: "PARCIAL",
      trasladosEjecutados: 7,
      trasladosFallidos: 2,
      ordenesCreadas: 1,
      valorTotalMovido: 1_234_567.89,
    });

    const fila = await obtenerEjecucion(id);
    expect(fila.estado).toBe("PARCIAL");
    expect(fila.trasladosEjecutados).toBe(7);
    expect(fila.trasladosFallidos).toBe(2);
    expect(fila.ordenesCreadas).toBe(1);
    expect(fila.valorTotalMovido).toBeCloseTo(1_234_567.89, 2);
    expect(fila.fechaFin).not.toBeNull();
    expect(fila.duracionSegundos).toBeGreaterThanOrEqual(0);
  });

  it("guarda el motivo del fallo", async () => {
    const id = await iniciarEjecucion("REAL", { actorEmail: ACTOR_SISTEMA });
    await finalizarEjecucion(id, { estado: "FALLIDO", error: "se cayó la conexión" });
    const fila = await obtenerEjecucion(id);
    expect(fila.estado).toBe("FALLIDO");
    expect(fila.error).toBe("se cayó la conexión");
  });

  it("recorta un error desmesurado en vez de llenar la tabla", async () => {
    const id = await iniciarEjecucion("REAL", { actorEmail: ACTOR_SISTEMA });
    await finalizarEjecucion(id, { estado: "FALLIDO", error: "x".repeat(5_000) });
    const fila = await obtenerEjecucion(id);
    expect(fila.error!.length).toBe(500);
  });

  it("registra también las simulaciones", async () => {
    // Saber quién estuvo probando qué antes de una ejecución real es justo el
    // contexto que hace falta cuando algo sale mal.
    const id = await iniciarEjecucion("SIMULACION", { actorEmail: EMAIL_B });
    expect((await obtenerEjecucion(id)).modo).toBe("SIMULACION");
  });
});

describe("quién la lanzó", () => {
  it("exige identificar al actor", async () => {
    await expect(iniciarEjecucion("REAL", { actorEmail: "   " })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("admite al sistema sin usuario en la tabla de cuentas", async () => {
    // Una corrida programada no tiene persona detrás, y no hace falta inventar
    // un usuario ficticio para registrarla.
    const id = await iniciarEjecucion("REAL", { actorEmail: ACTOR_SISTEMA });
    const fila = await obtenerEjecucion(id);
    expect(fila.actorId).toBeNull();
    expect(fila.actorEmail).toBe(ACTOR_SISTEMA);
  });

  it("conserva el correo aunque se borre la cuenta", async () => {
    // Una auditoría que pierde al responsable al dar de baja a un empleado no
    // sirve para auditar nada.
    const id = await iniciarEjecucion("REAL", { actorId: usuarioId, actorEmail: EMAIL_A });
    await prisma.usuario.delete({ where: { id: usuarioId } });

    const fila = await obtenerEjecucion(id);
    expect(fila.actorId).toBeNull();
    expect(fila.actorEmail).toBe(EMAIL_A);
  });

  it("rechaza un id de actor imposible", async () => {
    await expect(
      iniciarEjecucion("REAL", { actorId: 0, actorEmail: EMAIL_A }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("estadoSegunResultado", () => {
  it("todo bien es EXITOSO", () => {
    expect(estadoSegunResultado(5, 0)).toBe("EXITOSO");
    expect(estadoSegunResultado(0, 0)).toBe("EXITOSO");
  });

  it("algo sale y algo falla es PARCIAL", () => {
    expect(estadoSegunResultado(5, 2)).toBe("PARCIAL");
  });

  it("nada sale y hay fallos es FALLIDO", () => {
    expect(estadoSegunResultado(0, 3)).toBe("FALLIDO");
  });

  it("un error de la corrida entera manda sobre los conteos", () => {
    expect(estadoSegunResultado(10, 0, true)).toBe("FALLIDO");
  });
});

describe("consulta", () => {
  beforeEach(async () => {
    const a = await iniciarEjecucion("REAL", { actorId: usuarioId, actorEmail: EMAIL_A });
    await finalizarEjecucion(a, { estado: "EXITOSO", trasladosEjecutados: 3 });
    const b = await iniciarEjecucion("SIMULACION", { actorEmail: EMAIL_B });
    await finalizarEjecucion(b, { estado: "PARCIAL", trasladosFallidos: 1 });
    // Una que se queda abierta, como si el proceso hubiera muerto.
    await iniciarEjecucion("REAL", { actorEmail: EMAIL_B });
  });

  it("devuelve la más reciente primero", async () => {
    const filas = await listarEjecuciones();
    expect(filas).toHaveLength(3);
    for (let i = 1; i < filas.length; i++) {
      expect(filas[i - 1].fechaInicio.getTime()).toBeGreaterThanOrEqual(
        filas[i].fechaInicio.getTime(),
      );
    }
  });

  it("filtra por actor, modo y estado", async () => {
    expect(await listarEjecuciones({ actorId: usuarioId })).toHaveLength(1);
    expect(await listarEjecuciones({ modo: "SIMULACION" })).toHaveLength(1);
    expect(await listarEjecuciones({ estado: "PARCIAL" })).toHaveLength(1);
  });

  it("encuentra las corridas que se quedaron a medias", async () => {
    const abiertas = await listarEjecuciones({ soloAbiertas: true });
    expect(abiertas).toHaveLength(1);
    expect(abiertas[0].fechaFin).toBeNull();
  });

  it("filtra por fechas", async () => {
    const manana = new Date(Date.now() + 86_400_000);
    expect(await listarEjecuciones({ desde: manana })).toHaveLength(0);
    const ayer = new Date(Date.now() - 86_400_000);
    expect((await listarEjecuciones({ desde: ayer })).length).toBe(3);
  });

  it("da 404 con un id que no existe y 400 con uno inválido", async () => {
    await expect(obtenerEjecucion(999_999)).rejects.toMatchObject({ statusCode: 404 });
    await expect(obtenerEjecucion(0)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("lo que la base no deja escribir", () => {
  it("rechaza un modo inventado", async () => {
    await expect(
      prisma.auditoriaEjecucion.create({
        data: { modo: "ENSAYO_GENERAL", actorEmail: EMAIL_A },
      }),
    ).rejects.toThrow();
  });

  it("rechaza un estado inventado", async () => {
    await expect(
      prisma.auditoriaEjecucion.create({
        data: { modo: "REAL", actorEmail: EMAIL_A, estado: "REGULAR" },
      }),
    ).rejects.toThrow();
  });

  it("rechaza un actor sin identificar", async () => {
    // El NOT NULL solo no basta: una cadena vacía lo cumpliría sin identificar
    // a nadie.
    await expect(
      prisma.auditoriaEjecucion.create({ data: { modo: "REAL", actorEmail: "   " } }),
    ).rejects.toThrow();
  });

  it("rechaza conteos y valores negativos", async () => {
    await expect(
      prisma.auditoriaEjecucion.create({
        data: { modo: "REAL", actorEmail: EMAIL_A, trasladosEjecutados: -1 },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.auditoriaEjecucion.create({
        data: { modo: "REAL", actorEmail: EMAIL_A, valorTotalMovido: -5 },
      }),
    ).rejects.toThrow();
  });

  it("rechaza una corrida que termina antes de empezar", async () => {
    await expect(
      prisma.auditoriaEjecucion.create({
        data: {
          modo: "REAL",
          actorEmail: EMAIL_A,
          fechaInicio: new Date(),
          fechaFin: new Date(Date.now() - 60_000),
        },
      }),
    ).rejects.toThrow();
  });
});
