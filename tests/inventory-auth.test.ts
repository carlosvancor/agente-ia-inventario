import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createInventoryRouter } from "../src/api/inventory.routes";
import { errorHandler } from "../src/middlewares/error.middleware";
import { signToken } from "../src/utils/auth";
import type { InventoryRepository } from "../src/data/inventory.repository";

/**
 * Los seis endpoints de `/api/v1/inventory` exigen sesión.
 *
 * ── Qué agujero cierra esto ──────────────────────────────────────────────────
 *
 * Hasta FC-A1, `createInventoryRouter` no llevaba ni un middleware: los seis
 * respondían 200 a cualquiera que conociera la URL. No dependía de
 * `AUTH_ENFORCED` ni de `NODE_ENV` — sencillamente no había comprobación, así
 * que ninguna configuración podía cerrarlos.
 *
 * ── Por qué no hace falta base de datos ──────────────────────────────────────
 *
 * El repositorio se sustituye por un doble. Es lo correcto además de lo cómodo:
 * lo que se comprueba aquí es quién puede LLEGAR al controlador, y eso se
 * decide antes de tocar ningún dato. Un doble que cuenta sus llamadas permite
 * afirmar algo más fuerte que "respondió 401": que el origen de datos no se
 * consultó siquiera.
 */

// ── Doble del repositorio ────────────────────────────────────────────────────

const meta = (total: number) => ({
  page: 1,
  page_size: 50,
  total,
  generated_at: new Date(0).toISOString(),
  source_of_truth: "motorreglas" as const,
  filters_applied: {},
  filters_not_applied: [],
});

const PAGINA_VACIA = { data: [], meta: meta(0) };

/** Cuenta cuántas veces se consultó el origen de datos, y con qué. */
let llamadas: { metodo: string; params: unknown }[] = [];

const SKU_PEDIDO = "SKU-PEDIDO-1";

const repositorioDoble: InventoryRepository = {
  getStatus: async (params) => {
    llamadas.push({ metodo: "getStatus", params });
    // Devuelve SOLO lo que se le pidió: el doble imita a un origen que aplica
    // el filtro, para que la prueba del SKU compruebe el contrato y no la
    // amabilidad del doble.
    const filas =
      params.sku === SKU_PEDIDO
        ? [{ sku: SKU_PEDIDO, branch_id: 1, estado_inventario: "normal" }]
        : [];
    return { data: filas as never[], meta: meta(filas.length) };
  },
  getLowStock: async (params) => {
    llamadas.push({ metodo: "getLowStock", params });
    return PAGINA_VACIA as never;
  },
  getRisk: async (params) => {
    llamadas.push({ metodo: "getRisk", params });
    return PAGINA_VACIA as never;
  },
  getTransfers: async (params) => {
    llamadas.push({ metodo: "getTransfers", params });
    return PAGINA_VACIA as never;
  },
};

// ── Servidor de pruebas ──────────────────────────────────────────────────────

let servidor: Server;
let raiz: string;

beforeAll(async () => {
  const app = express();
  app.use("/api/v1/inventory", createInventoryRouter(repositorioDoble));
  app.use(errorHandler);
  servidor = await new Promise<Server>((listo) => {
    const s = app.listen(0, () => listo(s));
  });
  const { port } = servidor.address() as AddressInfo;
  raiz = `http://127.0.0.1:${port}/api/v1/inventory`;
});

afterAll(async () => {
  await new Promise<void>((listo) => servidor.close(() => listo()));
});

// ── Sesiones ─────────────────────────────────────────────────────────────────

/** El rol más bajo con permiso de lectura. */
const TOKEN_VENDEDOR = signToken({
  userId: 7,
  email: "vendedor@ejemplo.invalid",
  rol: "VENDEDOR",
  sucursalId: 3, organizationId: "org-pruebas",
});

/**
 * Un token bien firmado cuyo rol ya no está en la lista.
 *
 * No es un caso rebuscado: el propio middleware documenta que el rol viaja
 * firmado y no se reconsulta contra la tabla durante las ocho horas que dura el
 * token. Una cuenta a la que se le retira el rol conserva uno válido con un rol
 * que ya no debería abrir nada.
 */
const TOKEN_ROL_RETIRADO = signToken({
  userId: 8,
  email: "antiguo@ejemplo.invalid",
  rol: "BECARIO_TEMPORAL",
  sucursalId: null, organizationId: "org-pruebas",
});

/** Los seis endpoints, tal y como los monta el router. */
const LOS_SEIS = [
  "/status",
  "/low-stock",
  "/risk",
  "/transfers",
  "/summary",
  `/skus/${SKU_PEDIDO}`,
];

const pedir = (ruta: string, cabeceras: Record<string, string> = {}) =>
  fetch(raiz + ruta, { headers: cabeceras });

describe("los seis endpoints de inventario exigen sesión", () => {
  it("hay exactamente seis rutas que cubrir", () => {
    expect(LOS_SEIS).toHaveLength(6);
  });

  for (const ruta of LOS_SEIS) {
    it(`GET ${ruta} sin cabecera responde 401`, async () => {
      llamadas = [];
      const r = await pedir(ruta);
      expect(r.status).toBe(401);
      // Lo que de verdad importa: no se llegó al origen de datos.
      expect(llamadas).toEqual([]);
    });

    it(`GET ${ruta} con token inválido responde 401`, async () => {
      llamadas = [];
      const r = await pedir(ruta, { Authorization: "Bearer no-es-un-jwt" });
      expect(r.status).toBe(401);
      expect(llamadas).toEqual([]);
    });

    it(`GET ${ruta} con "Bearer" vacío responde 401`, async () => {
      llamadas = [];
      const r = await pedir(ruta, { Authorization: "Bearer " });
      expect(r.status).toBe(401);
      expect(llamadas).toEqual([]);
    });

    it(`GET ${ruta} con esquema que no es Bearer responde 401`, async () => {
      llamadas = [];
      const r = await pedir(ruta, { Authorization: `Basic ${TOKEN_VENDEDOR}` });
      expect(r.status).toBe(401);
      expect(llamadas).toEqual([]);
    });

    it(`GET ${ruta} con rol fuera de la lista responde 403`, async () => {
      llamadas = [];
      const r = await pedir(ruta, {
        Authorization: `Bearer ${TOKEN_ROL_RETIRADO}`,
      });
      expect(r.status).toBe(403);
      expect(llamadas).toEqual([]);
    });

    it(`GET ${ruta} con sesión válida responde 409 (tenancy, FC-B)`, async () => {
      // Hasta FC-B este caso daba 200. Ahora da 409 `tenancy_no_soportada`, y
      // el cambio es deliberado: estos seis leen de MotorReglas, que no distingue
      // organizaciones, así que servirlos devolvería los mismos datos a todos
      // los clientes. Se cierran hasta que su origen sepa de quién es cada fila.
      const r = await pedir(ruta, {
        Authorization: `Bearer ${TOKEN_VENDEDOR}`,
      });
      expect(r.status).toBe(409);
      const cuerpo = await r.json();
      expect(cuerpo.error).toBe("tenancy_no_soportada");
      // Y, sobre todo: no se consultó el origen.
      expect(llamadas).toEqual([]);
    });
  }
});

describe("el 401 no filtra nada", () => {
  it("el cuerpo del 401 no menciona SKU, sucursal ni existencias", async () => {
    const r = await pedir("/status");
    const texto = await r.text();
    expect(r.status).toBe(401);
    for (const palabra of ["sku", "sucursal", "stock", "existencia"]) {
      expect(texto.toLowerCase()).not.toContain(palabra);
    }
  });

  it("el 401 no devuelve el token recibido", async () => {
    const r = await pedir("/status", {
      Authorization: `Bearer ${TOKEN_ROL_RETIRADO}`,
    });
    const texto = await r.text();
    expect(texto).not.toContain(TOKEN_ROL_RETIRADO);
  });
});

describe("el 409 se aplica antes de tocar el origen de datos", () => {
  it("ninguna ruta consulta el repositorio, ni con sesión válida", async () => {
    llamadas = [];
    for (const ruta of LOS_SEIS) {
      await pedir(ruta, { Authorization: `Bearer ${TOKEN_VENDEDOR}` });
    }
    // Es la garantía que importa mientras el origen no sea consciente del
    // inquilino: no es que la respuesta se descarte, es que no se pide.
    expect(llamadas).toEqual([]);
  });

  it("el 409 nombra el motivo sin exponer la ruta interna del origen", async () => {
    const r = await pedir("/status", {
      Authorization: `Bearer ${TOKEN_VENDEDOR}`,
    });
    const texto = await r.text();
    expect(r.status).toBe(409);
    expect(texto).toContain("tenancy_no_soportada");
    for (const filtracion of ["MOTOR_REGLAS_BASE_URL", "127.0.0.1", "http://"]) {
      expect(texto).not.toContain(filtracion);
    }
  });
});
