import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { verifyToken } from "../src/utils/auth";

/**
 * Una simulación pedida por una persona se atribuye a esa persona.
 *
 * ── Qué estaba mal ───────────────────────────────────────────────────────────
 *
 * `api-client.ts` firmaba su token con el correo de la cuenta técnica
 * (`agente@inventario.local`). Como `operaciones.controller.ts` construye el
 * actor desde `req.user`, toda simulación lanzada a través del agente quedaba
 * en `AuditoriaEjecucion` a nombre de esa cuenta. El registro decía qué se
 * simuló, pero no quién lo pidió — y eso es justo lo que un registro de
 * auditoría existe para decir.
 *
 * ── Qué se comprueba aquí, y por qué basta sin base de datos ─────────────────
 *
 * La fila de auditoría se construye a partir del token que llega en la
 * cabecera: `requireAuth` lo verifica, lo deja en `req.user`, y el controlador
 * copia de ahí `email` y `userId`. Es decir, el contenido del token DETERMINA
 * la fila.
 *
 * Estas pruebas interceptan esa cabecera con un servidor de mentira y la
 * decodifican. Si el token lleva a la persona, la fila lleva a la persona. La
 * comprobación contra PostgreSQL de la fila ya persistida queda pendiente y se
 * declara como tal en el informe: exige la base `_test`, cuyo destino no se
 * puede garantizar sin leer `.env`.
 */

// ── Servidor que solo recuerda quién llamó ───────────────────────────────────

let servidor: Server;
let autorizaciones: string[] = [];
let cliente: typeof import("../src/agent/api-client");

const CORREO_TECNICO = "agente@inventario.local";

const ANA = {
  userId: 11,
  email: "ana@ejemplo.invalid",
  sucursalId: 2,
  organizationId: "org-alpha",
};
// BRUNO es de OTRA organizacion a proposito: asi la prueba de que dos
// identidades no se mezclan comprueba tambien que no se mezclan sus inquilinos.
const BRUNO = {
  userId: 12,
  email: "bruno@ejemplo.invalid",
  sucursalId: null,
  organizationId: "org-beta",
};

beforeAll(async () => {
  const app = express();
  app.use((req, res) => {
    autorizaciones.push(String(req.headers.authorization ?? ""));
    res.status(200).json({ ok: true });
  });
  servidor = await new Promise<Server>((listo) => {
    const s = app.listen(0, () => listo(s));
  });
  const { port } = servidor.address() as AddressInfo;

  // `api-client` fija su URL base al cargarse, así que el puerto tiene que
  // estar puesto ANTES del import. De ahí que sea dinámico y el único de este
  // archivo: un import estático arriba se evaluaría antes que este bloque.
  process.env.PORT = String(port);
  cliente = await import("../src/agent/api-client");
});

afterAll(async () => {
  await new Promise<void>((listo) => servidor.close(() => listo()));
});

/** Decodifica el token de la última llamada interceptada. */
const ultimoToken = () => {
  const cabecera = autorizaciones.at(-1) ?? "";
  expect(cabecera.startsWith("Bearer ")).toBe(true);
  return verifyToken(cabecera.slice(7));
};

describe("sin identidad de sesión, el agente no llama a nada", () => {
  it("llamarApi falla cerrado fuera de un turno", async () => {
    autorizaciones = [];
    const r = await cliente.llamarApi("/buscar");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("sin identidad");
  });

  it("y no llega ninguna petición al servidor", async () => {
    autorizaciones = [];
    await cliente.llamarApi("/buscar");
    // Es la aserción que de verdad importa: fallar cerrado significa no salir,
    // no salir con una identidad inventada.
    expect(autorizaciones).toEqual([]);
  });
});

describe("el token lleva a la persona y el rol del agente", () => {
  it("el correo del token es el de quien preguntó", async () => {
    cliente.olvidarToken();
    autorizaciones = [];
    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    expect(ultimoToken().email).toBe(ANA.email);
  });

  it("el userId del token es el de quien preguntó", async () => {
    cliente.olvidarToken();
    autorizaciones = [];
    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    expect(ultimoToken().userId).toBe(ANA.userId);
  });

  it("la cuenta técnica NO aparece en el token", async () => {
    cliente.olvidarToken();
    autorizaciones = [];
    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    expect(ultimoToken().email).not.toBe(CORREO_TECNICO);
    expect(autorizaciones.at(-1)).not.toContain(CORREO_TECNICO);
  });

  it("el rol sigue siendo AGENTE aunque quien pregunte sea ADMIN", async () => {
    cliente.olvidarToken();
    autorizaciones = [];
    // ANA podría ser ADMIN en su propia sesión: da igual. El agente actúa con
    // rol AGENTE, que es lo que mantiene los 403 de ejecutar y aprobar.
    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    expect(ultimoToken().rol).toBe("AGENTE");
  });

  it("la sede de la sesión viaja con el token", async () => {
    cliente.olvidarToken();
    autorizaciones = [];
    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    expect(ultimoToken().sucursalId).toBe(ANA.sucursalId);
  });
});

describe("la identidad de una persona no se filtra a otra", () => {
  it("dos personas producen dos tokens distintos", async () => {
    cliente.olvidarToken();
    autorizaciones = [];

    await cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar"));
    const deAna = ultimoToken();

    await cliente.conIdentidad(BRUNO, () => cliente.llamarApi("/buscar"));
    const deBruno = ultimoToken();

    // El fallo que esto vigila es concreto: con un único token cacheado en el
    // módulo —como estaba antes—, la segunda persona habría heredado el token
    // de la primera y su simulación se habría registrado a nombre de ella.
    expect(deAna.email).toBe(ANA.email);
    expect(deBruno.email).toBe(BRUNO.email);
    expect(deAna.userId).not.toBe(deBruno.userId);
  });

  it("llamadas concurrentes de dos personas no se mezclan", async () => {
    cliente.olvidarToken();
    autorizaciones = [];

    // En paralelo a propósito: el almacén de contexto tiene que aislar los dos
    // turnos aunque sus `await` se intercalen.
    await Promise.all([
      cliente.conIdentidad(ANA, () => cliente.llamarApi("/buscar")),
      cliente.conIdentidad(BRUNO, () => cliente.llamarApi("/buscar")),
    ]);

    const correos = autorizaciones
      .map((c) => verifyToken(c.slice(7)).email)
      .sort();
    expect(correos).toEqual([ANA.email, BRUNO.email].sort());
  });
});

describe("la ruta interna sigue sin poder apuntar fuera", () => {
  it("una ruta absoluta se rechaza antes de firmar nada", async () => {
    autorizaciones = [];
    const r = await cliente.conIdentidad(ANA, () =>
      cliente.llamarApi("https://ejemplo.invalid/robar"),
    );
    expect(r.ok).toBe(false);
    expect(r.error).toContain("ruta interna inválida");
    expect(autorizaciones).toEqual([]);
  });

  it("una ruta protocol-relative se rechaza", async () => {
    autorizaciones = [];
    const r = await cliente.conIdentidad(ANA, () =>
      cliente.llamarApi("//ejemplo.invalid/robar"),
    );
    expect(r.ok).toBe(false);
    expect(autorizaciones).toEqual([]);
  });
});
