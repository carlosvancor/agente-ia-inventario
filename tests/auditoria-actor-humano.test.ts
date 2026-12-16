import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import operacionesRoutes from "../src/routes/operaciones.routes";
import { errorHandler } from "../src/middlewares/error.middleware";
import { prisma } from "../src/utils/prisma";
import { ORG_PRUEBAS } from "./setup";

/**
 * La fila de auditoría lleva el nombre de la persona, no el del agente.
 *
 * ── Por qué esta prueba recorre la cadena entera ─────────────────────────────
 *
 * `tests/actor-humano.test.ts` comprueba el token que el agente firma. Es
 * necesario pero no suficiente: entre ese token y la fila persistida están
 * `requireAuth`, `requireRole`, el controlador y `resolverActorId`, y cualquiera
 * de los cuatro podría perder la identidad por el camino sin que aquella suite
 * se enterara.
 *
 * Aquí se levanta el router REAL de operaciones en un puerto efímero, se apunta
 * el cliente del agente a él y se comprueba lo que quedó en PostgreSQL. Lo que
 * se afirma no es "respondió 200": es que `AuditoriaEjecucion.actorEmail` y
 * `actorId` son los de la persona.
 *
 * ── Destino ──────────────────────────────────────────────────────────────────
 *
 * Base `*_test`, la que resuelve `tests/db-url.ts`, con sus cuatro cerrojos:
 * sufijo, host local, puerto del piloto y lista negra de bases protegidas.
 */

const CORREO_TECNICO = "agente@inventario.local";
const CORREO_HUMANO = "persona.auditada@ejemplo.invalid";

let servidor: Server;
let cliente: typeof import("../src/agent/api-client");
let humano: {
  userId: number;
  email: string;
  sucursalId: number | null;
  organizationId: string;
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/operaciones", operacionesRoutes);
  app.use(errorHandler);

  servidor = await new Promise<Server>((listo) => {
    const s = app.listen(0, () => listo(s));
  });
  const { port } = servidor.address() as AddressInfo;

  // El puerto tiene que estar puesto antes de cargar el cliente: fija su URL
  // base al importarse.
  process.env.PORT = String(port);
  cliente = await import("../src/agent/api-client");

  // La persona. Se crea de verdad para que `resolverActorId` pueda enlazar la
  // fila con una cuenta existente: con un id inventado el vínculo quedaría nulo
  // y la prueba pasaría por el motivo equivocado.
  const rol = await prisma.rol.upsert({
    where: { nombre: "ADMIN" },
    update: {},
    create: { nombre: "ADMIN" },
  });
  await prisma.usuario.deleteMany({ where: { email: CORREO_HUMANO } });
  const cuenta = await prisma.usuario.create({
    data: {
      email: CORREO_HUMANO,
      nombre: "Persona Auditada",
      // No es una contraseña: la cuenta existe para que la auditoría tenga con
      // qué enlazar, y por esta prueba no pasa ningún login.
      passwordHash: "no-es-una-contrasena-real",
      rolId: rol.id,
    },
    select: { id: true },
  });
  humano = {
    userId: cuenta.id,
    email: CORREO_HUMANO,
    sucursalId: null,
    organizationId: ORG_PRUEBAS,
  };
});

afterAll(async () => {
  await prisma.auditoriaEjecucion.deleteMany({
    where: { actorEmail: { in: [CORREO_HUMANO, CORREO_TECNICO] } },
  });
  await prisma.usuario.deleteMany({ where: { email: CORREO_HUMANO } });
  await new Promise<void>((listo) => servidor.close(() => listo()));
});

beforeEach(async () => {
  cliente.olvidarToken();
  await prisma.auditoriaEjecucion.deleteMany({
    where: { actorEmail: { in: [CORREO_HUMANO, CORREO_TECNICO] } },
  });
});

/** La última fila de auditoría, sea de quien sea. */
const ultimaFila = () =>
  prisma.auditoriaEjecucion.findFirst({ orderBy: { id: "desc" } });

const simularComoAgente = (ruta: string) =>
  cliente.conIdentidad(humano, () =>
    cliente.llamarApi(ruta, { metodo: "POST" }),
  );

describe("una simulación pedida por una persona queda a su nombre", () => {
  it("traslados/simular deja fila con el correo de la persona", async () => {
    const r = await simularComoAgente("/operaciones/traslados/simular");
    expect(r.status).toBe(200);

    const fila = await ultimaFila();
    expect(fila, "la simulación debe dejar constancia").toBeTruthy();
    expect(fila!.actorEmail).toBe(CORREO_HUMANO);
  });

  it("y NO a nombre de la cuenta técnica del agente", async () => {
    await simularComoAgente("/operaciones/traslados/simular");
    const fila = await ultimaFila();
    // Es la regresión exacta que se corrigió: antes esta aserción fallaba.
    expect(fila!.actorEmail).not.toBe(CORREO_TECNICO);
  });

  it("el actorId enlaza con la cuenta real de la persona", async () => {
    await simularComoAgente("/operaciones/traslados/simular");
    const fila = await ultimaFila();
    expect(fila!.actorId).toBe(humano.userId);
  });

  it("queda marcada como SIMULACION, no como corrida real", async () => {
    await simularComoAgente("/operaciones/traslados/simular");
    const fila = await ultimaFila();
    expect(fila!.modo).toBe("SIMULACION");
  });

  it("reposicion/simular se atribuye igual", async () => {
    const r = await simularComoAgente("/operaciones/reposicion/simular");
    expect(r.status).toBe(200);
    const fila = await ultimaFila();
    expect(fila!.actorEmail).toBe(CORREO_HUMANO);
    expect(fila!.actorEmail).not.toBe(CORREO_TECNICO);
  });
});

describe("el rol AGENTE sigue sin poder ejecutar ni aprobar", () => {
  it("traslados/ejecutar responde 403 al agente", async () => {
    const r = await simularComoAgente("/operaciones/traslados/ejecutar");
    expect(r.status).toBe(403);
  });

  it("reposicion/ejecutar responde 403 al agente", async () => {
    const r = await simularComoAgente("/operaciones/reposicion/ejecutar");
    expect(r.status).toBe(403);
  });

  it("un 403 no deja fila de auditoría: no llegó a correr nada", async () => {
    await simularComoAgente("/operaciones/traslados/ejecutar");
    const fila = await prisma.auditoriaEjecucion.findFirst({
      where: { actorEmail: { in: [CORREO_HUMANO, CORREO_TECNICO] } },
    });
    expect(fila).toBeNull();
  });

  it("que la persona sea ADMIN no le da al agente permiso de ejecutar", async () => {
    // La cuenta de `humano` tiene rol ADMIN en la tabla. El token que firma el
    // agente lleva rol AGENTE a propósito, y es el token —no la cuenta— lo que
    // decide. Si algún día se propagara el rol de la persona, este caso lo
    // detecta: pasaría de 403 a 200.
    const r = await simularComoAgente("/operaciones/traslados/ejecutar");
    expect(r.status).toBe(403);
  });
});

describe("la identidad no se puede suplantar desde el cliente", () => {
  it("sin sesión no se llega siquiera a pedir: 401", async () => {
    const r = await fetch(
      `http://127.0.0.1:${(servidor.address() as AddressInfo).port}` +
        "/api/operaciones/traslados/simular",
      { method: "POST" },
    );
    expect(r.status).toBe(401);
    expect(await ultimaFila()).toBeNull();
  });

  it("un actorEmail en el cuerpo no cambia a quién se atribuye", async () => {
    const puerto = (servidor.address() as AddressInfo).port;
    // Se manda un cuerpo con identidad falsificada usando el token del agente,
    // que sí es válido. La frontera debe rechazarlo en vez de aceptarlo y
    // atribuir la corrida a quien diga el cuerpo.
    const token = await cliente.conIdentidad(humano, async () => {
      // Se obtiene un token real reutilizando el camino del agente.
      let capturado = "";
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        capturado = String(
          (init?.headers as Record<string, string>)?.Authorization ?? "",
        );
        return original(url, init);
      }) as typeof fetch;
      await cliente.llamarApi("/operaciones/traslados/simular", {
        metodo: "POST",
      });
      globalThis.fetch = original;
      return capturado.replace("Bearer ", "");
    });

    await prisma.auditoriaEjecucion.deleteMany({
      where: { actorEmail: { in: [CORREO_HUMANO, CORREO_TECNICO] } },
    });

    const r = await fetch(
      `http://127.0.0.1:${puerto}/api/operaciones/traslados/simular`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ actorEmail: "intruso@ejemplo.invalid" }),
      },
    );

    // 400: `claveProhibida` nombra la clave en vez de ignorarla en silencio.
    expect(r.status).toBe(400);

    const fila = await prisma.auditoriaEjecucion.findFirst({
      where: { actorEmail: "intruso@ejemplo.invalid" },
    });
    expect(fila, "el intruso no puede aparecer en la auditoría").toBeNull();
  });
});
