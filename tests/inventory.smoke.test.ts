/**
 * Smoke tests de la API de inventario v1.
 *
 * Dos bloques con propósitos distintos:
 *
 * 1. E2E contra un servidor real (happy paths + 400). Requiere la API levantada
 *    y MotorReglas accesible. Si el servidor no responde, la suite se salta con un
 *    aviso en vez de fallar: un smoke test no debe romper CI por un entorno
 *    ausente.
 *
 * 2. Mapeo de errores en memoria (502 / 500). Monta el router con un
 *    repositorio doble que lanza a voluntad, así que es determinista y no
 *    depende de MotorReglas.
 *
 * Los asserts son sobre SHAPE y ESTADOS, nunca sobre valores concretos de
 * stock: MotorReglas es la fuente de verdad y sus cifras cambian.
 *
 * Ejecutar:  npm run test:smoke
 */

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, describe, expect, it } from "vitest";
import { createInventoryRouter } from "../src/api/inventory.routes";
import { signToken } from "../src/utils/auth";
import {
  InventoryDataSourceError,
  InventoryShapeError,
  type InventoryRepository,
} from "../src/data/inventory.repository";

// ── Configuración ─────────────────────────────────────────────────────────────

const BASE_URL = process.env.SMOKE_BASE_URL ?? "http://localhost:3002";
const V1 = `${BASE_URL}/api/v1/inventory`;

const ESTADOS = ["normal", "riesgo", "bajo", "agotado"];
const MOTIVOS = [
  "sin_alerta",
  "days_of_cover_lt_window",
  "stock_lte_reorder_point",
  "stock_cero",
];

type Json = Record<string, unknown>;

/**
 * Sesión de lectura para el smoke.
 *
 * Los seis endpoints v1 exigen token desde FC-A1. El smoke firma el suyo en
 * memoria en vez de pasar por `/api/auth/login`: no necesita una cuenta real en
 * la base —solo comprueba forma de respuesta y contratos— y depender del login
 * lo ataría a que exista un usuario sembrado.
 *
 * El rol es VENDEDOR a propósito, el más bajo con permiso de lectura: si algún
 * día alguien estrecha `ROLES_LECTURA`, esta suite se entera.
 */
const TOKEN_LECTOR = signToken({
  userId: 1,
  email: "smoke@ejemplo.invalid",
  rol: "VENDEDOR",
  sucursalId: null, organizationId: "org-pruebas",
});

const getJson = async (
  url: string,
  cabeceras: Record<string, string> = {
    Authorization: `Bearer ${TOKEN_LECTOR}`,
  },
): Promise<{ status: number; body: Json }> => {
  const res = await fetch(url, { headers: cabeceras });
  const body = (await res.json().catch(() => ({}))) as Json;
  return { status: res.status, body };
};

/** Preflight: si la API no está arriba, los E2E se saltan en vez de fallar. */
const serverUp = await fetch(`${BASE_URL}/health`, {
  signal: AbortSignal.timeout(3000),
})
  .then((r) => r.ok)
  .catch(() => false);

if (!serverUp) {
  console.warn(
    `⚠️  ${BASE_URL} no responde: se omiten los smoke E2E. ` +
      `Levanta la API con "npm run dev" (o define SMOKE_BASE_URL).`,
  );
}

// ── Helpers de aserción ───────────────────────────────────────────────────────

const expectPaginatedEnvelope = (body: Json): Json[] => {
  expect(Array.isArray(body.data)).toBe(true);

  const meta = body.meta as Json;
  expect(meta).toBeDefined();
  expect(typeof meta.page).toBe("number");
  expect(typeof meta.page_size).toBe("number");
  expect(typeof meta.total).toBe("number");
  expect(meta.source_of_truth).toBe("motorreglas");
  expect(typeof meta.generated_at).toBe("string");

  return body.data as Json[];
};

/** Campos que todo item resuelto debe traer, venga de la rama que venga. */
const expectResolvedItem = (item: Json): void => {
  expect(typeof item.sku).toBe("string");
  expect(typeof item.branch_id).toBe("string");
  expect(ESTADOS).toContain(item.estado_inventario);
  expect(MOTIVOS).toContain(item.motivo_estado);
  expect(typeof item.agotado).toBe("boolean");
  expect(typeof item.reorder_point).toBe("number");
  expect(typeof item.umbral_aplicado).toBe("number");
  expect(["local", "global"]).toContain(item.regla_origen);
  expect(item.source_of_truth).toBe("motorreglas");
};

// ── 1. Smoke E2E ──────────────────────────────────────────────────────────────

describe.skipIf(!serverUp)("Inventory API smoke tests (E2E)", () => {
  it("GET /health responde 200 con la BD arriba", async () => {
    const { status, body } = await getJson(`${BASE_URL}/health`);
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
  });

  it("GET /status devuelve envelope y items con estado resuelto", async () => {
    const { status, body } = await getJson(`${V1}/status?page=1&page_size=5`);
    expect(status).toBe(200);

    const data = expectPaginatedEnvelope(body);
    // El entorno puede estar sin datos: en ese caso basta el envelope.
    data.forEach(expectResolvedItem);
  });

  it("GET /low-stock solo devuelve items bajo o agotado", async () => {
    const { status, body } = await getJson(`${V1}/low-stock?page_size=10`);
    expect(status).toBe(200);

    const data = expectPaginatedEnvelope(body);
    data.forEach((item) => {
      expectResolvedItem(item);
      expect(["bajo", "agotado"]).toContain(item.estado_inventario);
      expect(["stock_lte_reorder_point", "stock_cero"]).toContain(
        item.motivo_estado,
      );
    });
  });

  it("GET /risk respeta la precedencia bajo > riesgo", async () => {
    const { status, body } = await getJson(`${V1}/risk?page_size=10`);
    expect(status).toBe(200);

    const data = expectPaginatedEnvelope(body);
    data.forEach((item) => {
      expectResolvedItem(item);
      expect(["bajo", "riesgo", "normal"]).toContain(item.estado_inventario);

      // Precedencia: por debajo del umbral el estado es 'bajo', nunca 'riesgo'.
      if (
        typeof item.stock === "number" &&
        typeof item.umbral_aplicado === "number" &&
        item.stock <= item.umbral_aplicado
      ) {
        expect(item.estado_inventario).not.toBe("riesgo");
      }
    });
  });

  it("GET /transfers devuelve pares origen/destino sin estado de riesgo", async () => {
    const { status, body } = await getJson(`${V1}/transfers?page_size=10`);
    expect(status).toBe(200);

    const data = expectPaginatedEnvelope(body);
    data.forEach((item) => {
      expect(typeof item.sku).toBe("string");
      expect(typeof item.destino_branch_id).toBe("string");
      expect(typeof item.origen_branch_id).toBe("string");
      expect(typeof item.suggested_transfer_qty).toBe("number");
      expect(typeof item.umbral_aplicado).toBe("number");

      // Esta query no calcula cobertura, así que 'riesgo' es imposible.
      expect(["agotado", "bajo", "normal"]).toContain(item.estado_inventario);
      expect(item.estado_inventario).not.toBe("riesgo");
    });
  });

  it("GET /summary devuelve los seis conteos y su meta", async () => {
    const { status, body } = await getJson(`${V1}/summary`);
    expect(status).toBe(200);

    const data = body.data as Json;
    for (const key of [
      "total_skus",
      "branches",
      "bajo_stock_count",
      "riesgo_count",
      "agotado_count",
      "transfer_candidates_count",
    ]) {
      expect(typeof data[key]).toBe("number");
    }

    const meta = body.meta as Json;
    expect(meta.source_of_truth).toBe("motorreglas");
    expect(typeof meta.generated_at).toBe("string");
  });

  it("GET /skus/:sku devuelve el estado del SKU por sucursal", async () => {
    // Arrange: se toma un SKU real de /status en vez de fijar uno a mano.
    // Si /status no devolvió una colección (p. ej. un 502), no hay nada que
    // encadenar: se corta aquí para que el fallo lo reporte SU propio test y
    // éste no muera con un TypeError que oculta la causa real.
    const { body: statusBody } = await getJson(`${V1}/status?page_size=1`);
    if (!Array.isArray(statusBody.data)) return;
    const first = (statusBody.data as Json[])[0];
    if (!first) return; // Entorno sin datos: nada que consultar.

    const { status, body } = await getJson(
      `${V1}/skus/${encodeURIComponent(String(first.sku))}`,
    );
    expect(status).toBe(200);

    const data = expectPaginatedEnvelope(body);
    // No se compara contra `first.sku`: la query ordena por stock y no desempata,
    // así que dos llamadas pueden devolver SKUs distintos con el mismo stock. Lo
    // que importa es que TODAS las filas correspondan a un único SKU.
    const skus = new Set(data.map((item) => item.sku));
    expect(skus.size).toBeLessThanOrEqual(1);
    data.forEach(expectResolvedItem);
  });

  // ── Validación de entrada ───────────────────────────────────────────────────

  it("GET /status con page=-1 responde 400", async () => {
    const { status, body } = await getJson(`${V1}/status?page=-1`);
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_query_parameter");
    expect(body.parameter).toBe("page");
  });

  it("GET /status con page_size no numérico responde 400", async () => {
    const { status, body } = await getJson(`${V1}/status?page_size=abc`);
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_query_parameter");
    expect(body.parameter).toBe("page_size");
  });

  it("GET /status con estado fuera del vocabulario responde 400", async () => {
    const { status, body } = await getJson(`${V1}/status?estado=inexistente`);
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_query_parameter");
    expect(body.parameter).toBe("estado");
  });
});

// ── 2. Mapeo de errores (en memoria, determinista) ────────────────────────────

/** Repositorio doble: siempre falla con el error indicado. */
const failingRepository = (error: Error): InventoryRepository => {
  const fail = async (): Promise<never> => {
    throw error;
  };
  return {
    getStatus: fail,
    getLowStock: fail,
    getRisk: fail,
    getTransfers: fail,
  };
};

/** Levanta el router con el repositorio dado en un puerto efímero. */
const mountRouter = async (
  repository: InventoryRepository,
): Promise<{ url: string; server: Server }> => {
  const app = express();
  app.use("/api/v1/inventory", createInventoryRouter(repository));

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/api/v1/inventory`, server };
};

const servers: Server[] = [];
afterAll(async () => {
  await Promise.all(
    servers.map((s) => new Promise<void>((done) => s.close(() => done()))),
  );
});

describe("Inventory API — mapeo de errores del repositorio", () => {
  it("InventoryDataSourceError se traduce a 502", async () => {
    const { url, server } = await mountRouter(
      failingRepository(
        new InventoryDataSourceError("getStatus", new Error("upstream caído")),
      ),
    );
    servers.push(server);

    const { status, body } = await getJson(`${url}/status`);
    expect(status).toBe(502);
    expect(body.error).toBe("inventory_data_source_error");
    expect(body.operation).toBe("getStatus");
    expect(typeof body.message).toBe("string");
  });

  it("InventoryShapeError se traduce a 500 con el tipo e índice", async () => {
    const { url, server } = await mountRouter(
      failingRepository(
        new InventoryShapeError("InventoryResolvedItem", 3, { sku: "X" }),
      ),
    );
    servers.push(server);

    const { status, body } = await getJson(`${url}/status`);
    expect(status).toBe(500);
    expect(body.error).toBe("inventory_shape_error");
    expect(body.expectedType).toBe("InventoryResolvedItem");
    expect(body.index).toBe(3);
  });

  it("un error desconocido NO se enmascara como 502", async () => {
    const { url, server } = await mountRouter(
      failingRepository(new Error("fallo inesperado")),
    );
    servers.push(server);

    // Sin error handler montado, Express responde 500 por defecto. Lo que
    // importa es que no se etiquete como fallo del data source.
    const { status, body } = await getJson(`${url}/status`);
    expect(status).toBe(500);
    expect(body.error).not.toBe("inventory_data_source_error");
  });
});
