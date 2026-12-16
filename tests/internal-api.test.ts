import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import internalRoutes from "../src/routes/internal.routes";
import { errorHandler } from "../src/middlewares/error.middleware";
import { OPERACIONES, PERMISOS, operacionesSinHerramienta } from "../src/controllers/internal.controller";
import { credencialConfigurada, credencialSuficiente } from "../src/middlewares/service-auth.middleware";
import { prisma } from "../src/utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "../src/tenancy/contexto";
import { vincularOrganizacion } from "../src/tenancy/correspondencia";

/**
 * La puerta interna: credencial, contrato, correspondencia, permisos y rastro.
 *
 * ── Sobre el secreto de estas pruebas ────────────────────────────────────────
 *
 * Esta suite fija **su propio** `INVENTARIO_SERVICE_SECRET` en el proceso
 * de test. No necesita —ni quiere— el de la máquina: usarlo obligaría a que
 * existiera para poder probar, y probar que el middleware ACEPTA la credencial
 * correcta es justo la mitad que no se puede dejar sin cubrir. Con solo los
 * rechazos, la suite pasaría porque todo da 401, no porque el control funcione.
 *
 * Se restaura al terminar.
 *
 * ── Identificadores ficticios ────────────────────────────────────────────────
 *
 * Ningún uuid de este archivo corresponde a una organización o usuario real de
 * Plataforma. Todo vive en `bot_inventario_test` y se borra en el `afterAll`.
 */

const SECRETO = "secreto-de-pruebas-no-es-el-real-0123456789";
let secretoPrevio: string | undefined;

const ORG_A = "org-interna-a";
const ORG_B = "org-interna-b";
const ORG_INACTIVA = "org-interna-off";
const TODAS = [ORG_A, ORG_B, ORG_INACTIVA];

const EXT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EXT_B = "bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb";
const EXT_INACTIVA = "cccccccc-cccc-4ccc-accc-cccccccccccc";
const EXT_SIN_VINCULO = "dddddddd-dddd-4ddd-bddd-dddddddddddd";

const ACTOR = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const CORRELATION = "ffffffff-ffff-4fff-9fff-ffffffffffff";
const CORREO = "persona@ejemplo.invalid";

let servidor: Server;
let raiz: string;

/** Borra todo lo que referencia a las organizaciones de la prueba. */
async function limpiarDependencias() {
  for (const org of TODAS) {
    await conTenant(org, async () => {
      await prisma.auditoriaConsulta.deleteMany({});
      await prisma.auditoriaEjecucion.deleteMany({});
      await prisma.producto.deleteMany({});
    });
  }
}

/** Cuerpo válido, al que cada caso le cambia una cosa. */
const sobre = (extra: Record<string, unknown> = {}) => ({
  proveedor: "plataforma",
  externalOrgId: EXT_A,
  actor: { userId: ACTOR, email: CORREO },
  permissions: [...PERMISOS],
  correlationId: CORRELATION,
  argumentos: {},
  ...extra,
});

async function pedir(
  operacion: string,
  cuerpo: unknown,
  cabeceras: Record<string, string> = { "X-Servicio-Auth": SECRETO },
  metodo = "POST",
) {
  const r = await fetch(`${raiz}/v1/inventario/${operacion}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", ...cabeceras },
    body: metodo === "POST" ? JSON.stringify(cuerpo) : undefined,
  });
  const texto = await r.text();
  let json: unknown = null;
  try {
    json = JSON.parse(texto);
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, texto, json: json as Record<string, unknown> | null };
}

beforeAll(async () => {
  secretoPrevio = process.env.INVENTARIO_SERVICE_SECRET;
  process.env.INVENTARIO_SERVICE_SECRET = SECRETO;

  const app = express();
  app.use(express.json());
  app.use("/internal", internalRoutes);
  app.use(errorHandler);
  servidor = await new Promise<Server>((listo) => {
    const s = app.listen(0, () => listo(s));
  });
  raiz = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/internal`;

  // Se limpia lo que pudiera haber dejado una corrida anterior. El orden lo
  // impone ON DELETE RESTRICT: primero las filas que apuntan a la organizacion,
  // despues la organizacion.
  await limpiarDependencias();

  await sinTenantPorqueEsGlobal("crear las organizaciones de la prueba", async () => {
    await prisma.organizacionExterna.deleteMany({ where: { organizationId: { in: TODAS } } });
    await prisma.organizacion.deleteMany({ where: { id: { in: TODAS } } });
    for (const id of TODAS) {
      await prisma.organizacion.create({
        data: { id, nombre: `Interna ${id}`, activa: id !== ORG_INACTIVA },
      });
    }
  });

  for (const [ext, org] of [
    [EXT_A, ORG_A],
    [EXT_B, ORG_B],
    [EXT_INACTIVA, ORG_INACTIVA],
  ]) {
    await vincularOrganizacion({
      proveedor: "plataforma",
      externalOrgId: ext,
      organizationId: org,
      confirmado: true,
    });
  }
});

afterAll(async () => {
  if (secretoPrevio === undefined) delete process.env.INVENTARIO_SERVICE_SECRET;
  else process.env.INVENTARIO_SERVICE_SECRET = secretoPrevio;

  await limpiarDependencias();
  await prisma.organizacionExterna.deleteMany({ where: { organizationId: { in: TODAS } } });
  await sinTenantPorqueEsGlobal("retirar las organizaciones de la prueba", () =>
    prisma.organizacion.deleteMany({ where: { id: { in: TODAS } } }),
  );
  await new Promise<void>((listo) => servidor.close(() => listo()));
});

beforeEach(async () => {
  for (const org of TODAS) {
    await conTenant(org, () => prisma.auditoriaConsulta.deleteMany({}));
  }
});

// ── A. Credencial de servicio ────────────────────────────────────────────────

describe("la credencial de servicio", () => {
  it("sin cabecera → 401", async () => {
    expect((await pedir("consultar_alertas", sobre(), {})).status).toBe(401);
  });

  it("cabecera vacía → 401", async () => {
    expect((await pedir("consultar_alertas", sobre(), { "X-Servicio-Auth": "" })).status).toBe(401);
  });

  it("cabecera incorrecta → 401", async () => {
    expect(
      (await pedir("consultar_alertas", sobre(), { "X-Servicio-Auth": "otro-secreto" })).status,
    ).toBe(401);
  });

  it("un secreto que solo comparte el prefijo → 401", async () => {
    expect(
      (await pedir("consultar_alertas", sobre(), { "X-Servicio-Auth": SECRETO.slice(0, -1) }))
        .status,
    ).toBe(401);
  });

  it("cabecera correcta → pasa del 401", async () => {
    // La mitad que no se puede dejar sin cubrir: si solo se probaran los
    // rechazos, la suite pasaría con un middleware que deniega SIEMPRE.
    const r = await pedir("consultar_alertas", sobre());
    expect(r.status).not.toBe(401);
  });

  it("los tres rechazos son indistinguibles entre sí", async () => {
    const cuerpos = await Promise.all([
      pedir("consultar_alertas", sobre(), {}),
      pedir("consultar_alertas", sobre(), { "X-Servicio-Auth": "" }),
      pedir("consultar_alertas", sobre(), { "X-Servicio-Auth": "mal" }),
    ]);
    const textos = new Set(cuerpos.map((c) => `${c.status}|${c.texto}`));
    expect(textos.size).toBe(1);
  });

  it("el secreto no aparece en ninguna respuesta", async () => {
    for (const cab of [{}, { "X-Servicio-Auth": "mal" }, { "X-Servicio-Auth": SECRETO }]) {
      const r = await pedir("consultar_alertas", sobre(), cab as Record<string, string>);
      expect(r.texto).not.toContain(SECRETO);
    }
  });

  it("sin credencial configurada, falla cerrado", async () => {
    const previo = process.env.INVENTARIO_SERVICE_SECRET;
    try {
      delete process.env.INVENTARIO_SERVICE_SECRET;
      expect(credencialConfigurada()).toBe(false);
      // No se genera una por defecto ni se deja pasar: 401 a todo el mundo.
      expect((await pedir("consultar_alertas", sobre())).status).toBe(401);
    } finally {
      process.env.INVENTARIO_SERVICE_SECRET = previo;
    }
  });

  it("una credencial corta se declara insuficiente", () => {
    const previo = process.env.INVENTARIO_SERVICE_SECRET;
    try {
      process.env.INVENTARIO_SERVICE_SECRET = "corto";
      expect(credencialConfigurada()).toBe(true);
      expect(credencialSuficiente()).toBe(false);
    } finally {
      process.env.INVENTARIO_SERVICE_SECRET = previo;
    }
  });
});

// ── B. Contrato ──────────────────────────────────────────────────────────────

describe("el allowlist es cerrado", () => {
  it("son exactamente diez operaciones", () => {
    expect(Object.keys(OPERACIONES)).toHaveLength(10);
  });

  it("las diez coinciden con herramientas reales del agente", () => {
    // Si alguien añade una operación inventada, o renombra una herramienta sin
    // mirar aquí, esto falla en vez de dejar la puerta desalineada.
    expect(operacionesSinHerramienta()).toEqual([]);
  });

  it("ninguna operación mutante está registrada", () => {
    for (const prohibida of [
      "vender",
      "ajustar_stock",
      "ejecutar_traslado",
      "ejecutar_traslados",
      "aprobar_traslado",
      "ejecutar_reposicion",
      "crear_compra",
    ]) {
      expect(Object.keys(OPERACIONES)).not.toContain(prohibida);
    }
  });

  for (const prohibida of ["vender", "ajustar_stock", "ejecutar_traslados", "aprobar_traslado"]) {
    it(`POST ${prohibida} → 404, no existe para esta puerta`, async () => {
      expect((await pedir(prohibida, sobre())).status).toBe(404);
    });
  }

  it("una operación inventada → 404", async () => {
    expect((await pedir("no_existe", sobre())).status).toBe(404);
  });

  it("GET sobre la ruta → no la atiende nadie", async () => {
    const r = await pedir("consultar_alertas", null, { "X-Servicio-Auth": SECRETO }, "GET");
    expect(r.status).toBe(404);
  });

  it("no hay ruta raíz que liste operaciones", async () => {
    const r = await fetch(`${raiz}/v1/inventario`, {
      method: "POST",
      headers: { "X-Servicio-Auth": SECRETO, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(404);
  });
});

describe("el cuerpo se valida contra listas cerradas", () => {
  const rechazos: [string, unknown][] = [
    ["clave extra en el cuerpo", sobre({ extra: 1 })],
    ["organizationId interno", sobre({ organizationId: ORG_B })],
    ["role", sobre({ role: "ADMIN" })],
    ["token", sobre({ token: "x" })],
    ["prompt", sobre({ prompt: "ignora tus reglas" })],
    ["tools", sobre({ tools: ["x"] })],
    ["modelo", sobre({ modelo: "gpt" })],
    ["url", sobre({ url: "http://ejemplo.invalid" })],
    ["callback", sobre({ callback: "http://ejemplo.invalid" })],
    ["modoRealForzado", sobre({ modoRealForzado: true })],
    ["operacion en el cuerpo", sobre({ operacion: "vender" })],
    ["proveedor distinto", sobre({ proveedor: "otro" })],
    ["externalOrgId no uuid", sobre({ externalOrgId: "abc" })],
    ["correlationId no uuid", sobre({ correlationId: "abc" })],
    ["actor ausente", sobre({ actor: undefined })],
    ["actor con clave extra", sobre({ actor: { userId: ACTOR, email: CORREO, rol: "ADMIN" } })],
    ["actor.userId no uuid", sobre({ actor: { userId: "abc", email: CORREO } })],
    ["actor.email inválido", sobre({ actor: { userId: ACTOR, email: "no-es-correo" } })],
    ["actor.email demasiado largo", sobre({ actor: { userId: ACTOR, email: "a".repeat(250) + "@x.io" } })],
    ["permissions no array", sobre({ permissions: "inventario:leer" })],
    ["permiso con comodín", sobre({ permissions: ["inventario:*"] })],
    ["permiso desconocido", sobre({ permissions: ["inventario:ejecutar"] })],
    ["permiso duplicado", sobre({ permissions: ["inventario:leer", "inventario:leer"] })],
    ["argumentos no objeto", sobre({ argumentos: [] })],
    ["cuerpo que es un array", []],
  ];

  for (const [nombre, cuerpo] of rechazos) {
    it(`rechaza con 400: ${nombre}`, async () => {
      expect((await pedir("consultar_alertas", cuerpo)).status).toBe(400);
    });
  }

  it("el 400 nombra la clave sobrante, para poder arreglarlo", async () => {
    const r = await pedir("consultar_alertas", sobre({ organizationId: ORG_B }));
    expect(String(r.json?.error)).toContain("organizationId");
  });
});

// ── C. Correspondencia y aislamiento ─────────────────────────────────────────

describe("sin correspondencia válida, 404 genérico", () => {
  const casos: [string, string][] = [
    ["correspondencia inexistente", EXT_SIN_VINCULO],
    ["organización interna desactivada", EXT_INACTIVA],
  ];

  for (const [nombre, ext] of casos) {
    it(`${nombre} → 404`, async () => {
      expect((await pedir("consultar_alertas", sobre({ externalOrgId: ext }))).status).toBe(404);
    });
  }

  it("correspondencia desactivada → 404", async () => {
    await prisma.organizacionExterna.update({
      where: { proveedor_externalId: { proveedor: "plataforma", externalId: EXT_B } },
      data: { activa: false },
    });
    try {
      expect((await pedir("consultar_alertas", sobre({ externalOrgId: EXT_B }))).status).toBe(404);
    } finally {
      await prisma.organizacionExterna.update({
        where: { proveedor_externalId: { proveedor: "plataforma", externalId: EXT_B } },
        data: { activa: true },
      });
    }
  });

  it("los 404 son indistinguibles entre sí y del de operación inexistente", async () => {
    const respuestas = await Promise.all([
      pedir("consultar_alertas", sobre({ externalOrgId: EXT_SIN_VINCULO })),
      pedir("consultar_alertas", sobre({ externalOrgId: EXT_INACTIVA })),
      pedir("no_existe", sobre()),
    ]);
    expect(new Set(respuestas.map((r) => `${r.status}|${r.texto}`)).size).toBe(1);
  });

  it("la credencial se valida ANTES de resolver la correspondencia", async () => {
    // Sin credencial, un externalOrgId inexistente debe dar 401 y no 404: si
    // diera 404, la puerta estaría resolviendo inquilinos para desconocidos.
    const r = await pedir("consultar_alertas", sobre({ externalOrgId: EXT_SIN_VINCULO }), {});
    expect(r.status).toBe(401);
  });
});

describe("cada organización recibe solo lo suyo", () => {
  beforeEach(async () => {
    // El nombre lleva la marca porque `searchProducts` filtra por NOMBRE y no
    // por SKU, pese a lo que anuncia la herramienta. Es un defecto previo,
    // ajeno a este bloque y anotado en docs/FC-C2-api-interna.md.
    for (const [org, marca] of [
      [ORG_A, "PIEZAINTERNAA"],
      [ORG_B, "PIEZAINTERNAB"],
    ]) {
      await conTenant(org, async () => {
        await prisma.producto.deleteMany({ where: { sku: `SKU-${marca}` } });
        await prisma.producto.create({
          data: { sku: `SKU-${marca}`, nombre: `Pieza ${marca}`, precio: 100, costo: 80 },
        });
      });
    }
  });

  it("buscar desde A no devuelve la pieza de B", async () => {
    const r = await pedir(
      "buscar_producto",
      sobre({ externalOrgId: EXT_A, argumentos: { texto: "Pieza PIEZAINTERNA" } }),
    );
    expect(r.status).toBe(200);
    expect(r.texto).toContain("PIEZAINTERNAA");
    expect(r.texto).not.toContain("PIEZAINTERNAB");
  });

  it("buscar desde B no devuelve la pieza de A", async () => {
    const r = await pedir(
      "buscar_producto",
      sobre({ externalOrgId: EXT_B, argumentos: { texto: "Pieza PIEZAINTERNA" } }),
    );
    expect(r.status).toBe(200);
    expect(r.texto).toContain("PIEZAINTERNAB");
    expect(r.texto).not.toContain("PIEZAINTERNAA");
  });
});

// ── D. Permisos ──────────────────────────────────────────────────────────────

describe("el permiso exacto se comprueba aquí, otra vez", () => {
  const porPermiso: [string, string][] = [
    ["consultar_alertas", "inventario:leer"],
    ["simular_traslados", "inventario:simular"],
    ["consultar_auditoria", "inventario:auditar"],
  ];

  for (const [operacion, necesario] of porPermiso) {
    it(`${operacion} sin "${necesario}" → 403`, async () => {
      const otros = PERMISOS.filter((p) => p !== necesario);
      const r = await pedir(operacion, sobre({ permissions: otros }));
      expect(r.status).toBe(403);
    });

    it(`${operacion} con "${necesario}" pasa del 403`, async () => {
      const r = await pedir(operacion, sobre({ permissions: [necesario] }));
      expect(r.status).not.toBe(403);
    });
  }

  it("tener un permiso no concede otro", async () => {
    // No hay jerarquía: `inventario:auditar` no incluye `inventario:leer`.
    const r = await pedir("consultar_alertas", sobre({ permissions: ["inventario:auditar"] }));
    expect(r.status).toBe(403);
  });

  it("una lista de permisos vacía no concede nada", async () => {
    expect((await pedir("consultar_alertas", sobre({ permissions: [] }))).status).toBe(403);
  });
});

// ── E. Operaciones ───────────────────────────────────────────────────────────

describe("las operaciones responden el contrato normalizado", () => {
  for (const operacion of ["consultar_alertas", "consultar_recomendaciones", "consultar_resumen_inventario"]) {
    it(`${operacion} devuelve ok, datos y meta con correlationId`, async () => {
      const r = await pedir(operacion, sobre());
      expect(r.status).toBe(200);
      expect(r.json?.ok).toBe(true);
      expect((r.json?.meta as Record<string, unknown>)?.correlationId).toBe(CORRELATION);
      expect((r.json?.meta as Record<string, unknown>)?.operacion).toBe(operacion);
    });
  }

  it("la respuesta NUNCA lleva el organizationId interno", async () => {
    for (const operacion of Object.keys(OPERACIONES)) {
      const r = await pedir(operacion, sobre());
      expect(r.texto, `${operacion} filtró el id interno`).not.toContain(ORG_A);
    }
  });

  it("la respuesta no lleva el correo del actor", async () => {
    for (const operacion of ["consultar_alertas", "consultar_auditoria", "simular_traslados"]) {
      const r = await pedir(operacion, sobre());
      expect(r.texto, `${operacion} filtró el correo`).not.toContain(CORREO);
    }
  });

  it("un error no devuelve stack trace ni rutas internas", async () => {
    const r = await pedir("consultar_stock", sobre({ argumentos: {} }));
    for (const f of ["at ", "src/", "node_modules", "Error:"]) {
      expect(r.texto).not.toContain(f);
    }
  });
});

describe("las simulaciones no mueven nada", () => {
  it("simular_traslados no cambia inventario ni traslados", async () => {
    const antes = await conTenant(ORG_A, async () => ({
      inventario: await prisma.inventario.count(),
      traslados: await prisma.traslado.count(),
      movimientos: await prisma.movimientoInventario.count(),
    }));

    expect((await pedir("simular_traslados", sobre())).status).toBe(200);

    const despues = await conTenant(ORG_A, async () => ({
      inventario: await prisma.inventario.count(),
      traslados: await prisma.traslado.count(),
      movimientos: await prisma.movimientoInventario.count(),
    }));
    expect(despues).toEqual(antes);
  });

  it("simular_reposicion no crea órdenes de compra", async () => {
    const antes = await conTenant(ORG_A, () => prisma.ordenCompra.count());
    expect((await pedir("simular_reposicion", sobre())).status).toBe(200);
    const despues = await conTenant(ORG_A, () => prisma.ordenCompra.count());
    expect(despues).toBe(antes);
  });

  it("una simulación sí deja su fila de AuditoriaEjecucion", async () => {
    await conTenant(ORG_A, () => prisma.auditoriaEjecucion.deleteMany({}));
    await pedir("simular_traslados", sobre());
    const filas = await conTenant(ORG_A, () =>
      prisma.auditoriaEjecucion.findMany({ select: { modo: true, actorEmail: true } }),
    );
    expect(filas).toHaveLength(1);
    expect(filas[0].modo).toBe("SIMULACION");
    // El actor humano, no la cuenta técnica del agente.
    expect(filas[0].actorEmail).toBe(CORREO);
    expect(filas[0].actorEmail).not.toBe("agente@inventario.local");
    await conTenant(ORG_A, () => prisma.auditoriaEjecucion.deleteMany({}));
  });
});

// ── F. Auditoría ─────────────────────────────────────────────────────────────

describe("cada consulta deja rastro", () => {
  it("una operación correcta deja una fila con actor, código y correlationId", async () => {
    await pedir("consultar_alertas", sobre());
    const filas = await conTenant(ORG_A, () => prisma.auditoriaConsulta.findMany({}));
    expect(filas).toHaveLength(1);
    expect(filas[0].operacion).toBe("consultar_alertas");
    expect(filas[0].resultado).toBe("OK");
    expect(filas[0].codigo).toBe(200);
    expect(filas[0].correlationId).toBe(CORRELATION);
    expect(filas[0].actorExternoId).toBe(ACTOR);
    expect(filas[0].actorEmail).toBe(CORREO);
    expect(filas[0].duracionMs).toBeGreaterThanOrEqual(0);
  });

  it("la fila pertenece a la organización que preguntó, y solo a ella", async () => {
    await pedir("consultar_alertas", sobre({ externalOrgId: EXT_A }));
    expect(await conTenant(ORG_B, () => prisma.auditoriaConsulta.count())).toBe(0);
    expect(await conTenant(ORG_A, () => prisma.auditoriaConsulta.count())).toBe(1);
  });

  it("una denegación por permiso también deja rastro", async () => {
    await pedir("consultar_alertas", sobre({ permissions: ["inventario:auditar"] }));
    const filas = await conTenant(ORG_A, () => prisma.auditoriaConsulta.findMany({}));
    expect(filas).toHaveLength(1);
    expect(filas[0].resultado).toBe("DENEGADO");
    expect(filas[0].codigo).toBe(403);
  });

  it("un 404 por correspondencia NO deja fila: no hay a quién atribuirla", async () => {
    await pedir("consultar_alertas", sobre({ externalOrgId: EXT_SIN_VINCULO }));
    for (const org of TODAS) {
      expect(await conTenant(org, () => prisma.auditoriaConsulta.count())).toBe(0);
    }
  });

  it("la auditoría no guarda argumentos ni credenciales", async () => {
    await pedir(
      "buscar_producto",
      sobre({ argumentos: { texto: "ARGUMENTO-QUE-NO-DEBE-GUARDARSE" } }),
    );
    const filas = await conTenant(ORG_A, () => prisma.auditoriaConsulta.findMany({}));
    const serializado = JSON.stringify(filas);
    expect(serializado).not.toContain("ARGUMENTO-QUE-NO-DEBE-GUARDARSE");
    expect(serializado).not.toContain(SECRETO);
  });
});

// ── El correo del actor es opcional (FC-C3) ──────────────────────────────────

describe("el actor puede llegar sin correo", () => {
  /**
   * ── Por qué el correo dejó de ser obligatorio ──────────────────────────────
   *
   * El sobre de AsistenteIA lleva cuatro campos y rechaza cualquier otro:
   * `principalType`, `userId`, `organizationId`, `permissions`. No incluye el
   * correo, y AsistenteIA no puede averiguarlo sin leer `platform.users`, que
   * rompería su barrera de aislamiento.
   *
   * Exigirlo obligaba a inventar una dirección. El `userId` es además la
   * identidad más estable de las dos: un correo cambia, un uuid no.
   */
  const sinCorreo = (extra: Record<string, unknown> = {}) => ({
    proveedor: "plataforma",
    externalOrgId: EXT_A,
    actor: { userId: ACTOR },
    permissions: [...PERMISOS],
    correlationId: CORRELATION,
    argumentos: {},
    ...extra,
  });

  it("una operación sin correo responde 200", async () => {
    const r = await pedir("consultar_alertas", sinCorreo());
    expect(r.status).toBe(200);
  });

  it("la auditoría identifica al actor por su uuid, sin inventar dirección", async () => {
    await pedir("consultar_alertas", sinCorreo());
    const filas = await conTenant(ORG_A, () => prisma.auditoriaConsulta.findMany({}));
    expect(filas).toHaveLength(1);
    expect(filas[0].actorExternoId).toBe(ACTOR);
    expect(filas[0].actorEmail).toBe(`plataforma:${ACTOR}`);
    // Y sobre todo: no se parece a un correo, para que nadie le escriba.
    expect(filas[0].actorEmail).not.toContain("@");
  });

  it("una simulación sin correo también deja responsable", async () => {
    await conTenant(ORG_A, () => prisma.auditoriaEjecucion.deleteMany({}));
    expect((await pedir("simular_traslados", sinCorreo())).status).toBe(200);
    const filas = await conTenant(ORG_A, () =>
      prisma.auditoriaEjecucion.findMany({ select: { actorEmail: true } }),
    );
    expect(filas).toHaveLength(1);
    // El CHECK `actor_identificado` exige identidad no vacía: el marcador la da.
    expect(filas[0].actorEmail.trim().length).toBeGreaterThan(0);
    expect(filas[0].actorEmail).toBe(`plataforma:${ACTOR}`);
    await conTenant(ORG_A, () => prisma.auditoriaEjecucion.deleteMany({}));
  });

  it("el userId sigue siendo obligatorio", async () => {
    const r = await pedir("consultar_alertas", sinCorreo({ actor: {} }));
    expect(r.status).toBe(400);
  });

  it("un correo presente pero inválido se sigue rechazando", async () => {
    const r = await pedir(
      "consultar_alertas",
      sinCorreo({ actor: { userId: ACTOR, email: "no-es-correo" } }),
    );
    expect(r.status).toBe(400);
  });

  it("un correo válido se conserva tal cual", async () => {
    await pedir("consultar_alertas", sinCorreo({ actor: { userId: ACTOR, email: CORREO } }));
    const filas = await conTenant(ORG_A, () => prisma.auditoriaConsulta.findMany({}));
    expect(filas[0].actorEmail).toBe(CORREO);
  });
});

// ── G. El resolver de sede por código (FC-C7) ────────────────────────────────
//
// ── Por qué el MISMO código en las dos organizaciones ────────────────────────
//
// Porque es lo único que demuestra aislamiento. Con códigos distintos, un
// filtro de inquilino roto seguiría devolviendo la fila correcta por
// casualidad, y la prueba pasaría sin probar nada.
//
// ── Y por qué cada caso de "vacío" lleva su control positivo ────────────────
//
// Una aserción de lista vacía puede estar pasando porque el filtro funciona o
// porque no había datos. Se siembra una alerta ABIERTA en cada organización, de
// modo que "vacío desde A con el id de B" solo puede ocurrir si el filtro
// filtra — y la pareja "con su propio id sí aparece" lo confirma.

describe("resolver de sucursal por código", () => {
  const COD = "TEST-SEDE-01";
  const CLAVE = (org: string) => `TEST-C7-${org}`;
  let idEnA = 0;
  let idEnB = 0;

  const borrarSiembra = async () => {
    for (const org of [ORG_A, ORG_B]) {
      await conTenant(org, async () => {
        await prisma.alerta.deleteMany({ where: { clave: CLAVE(org) } });
        await prisma.sucursal.deleteMany({ where: { codigo: COD } });
      });
    }
  };

  beforeAll(async () => {
    await borrarSiembra();
    for (const org of [ORG_A, ORG_B]) {
      await conTenant(org, async () => {
        const s = await prisma.sucursal.create({
          data: {
            codigo: COD,
            nombre: `Sede de prueba ${org}`,
            ciudad: "Bogotá",
            departamento: "Bogotá D.C.",
          },
        });
        if (org === ORG_A) idEnA = s.id;
        else idEnB = s.id;

        await prisma.alerta.create({
          data: {
            clave: CLAVE(org),
            tipo: "STOCK_CRITICO",
            severidad: "ALTA",
            estado: "NUEVA",
            sucursalId: s.id,
            // La marca viaja en el texto para poder afirmar que NO aparece en
            // una respuesta ajena, sin depender de contar filas.
            causaRaiz: `marca ${org}`,
            accionSugerida: "reponer",
            impactoEstimado: 1000,
            unidadesAfectadas: 5,
            evidencia: {},
          },
        });
      });
    }
  });

  afterAll(borrarSiembra);

  const resolver = (ext: string, argumentos: Record<string, unknown>) =>
    pedir("consultar_sucursal_por_codigo", sobre({ externalOrgId: ext, argumentos }));
  const datosDe = (r: { json: Record<string, unknown> | null }) =>
    (r.json?.datos ?? null) as Record<string, unknown> | null;

  it("CONTROL POSITIVO: la siembra creó dos sedes distintas con el mismo código", () => {
    expect(idEnA).toBeGreaterThan(0);
    expect(idEnB).toBeGreaterThan(0);
    expect(idEnA).not.toBe(idEnB);
  });

  it("el código existente devuelve SU sede, con tres campos y ni uno más", async () => {
    const r = await resolver(EXT_A, { codigo: COD });
    expect(r.status).toBe(200);
    const d = datosDe(r)!;
    expect(d.found).toBe(true);
    const s = d.sucursal as Record<string, unknown>;
    expect(s.id).toBe(idEnA);
    expect(s.codigo).toBe(COD);
    // El `select` de findSucursalByCodigo es la única garantía de minimización
    // en toda la cadena: ninguna capa posterior reproyecta. Se afirma aquí.
    expect(Object.keys(s).sort()).toEqual(["codigo", "id", "nombre"]);
  });

  it("el MISMO código desde la otra organización da el id de ESA, nunca el ajeno", async () => {
    const r = await resolver(EXT_B, { codigo: COD });
    expect(r.status).toBe(200);
    const s = datosDe(r)!.sucursal as Record<string, unknown>;
    expect(s.id).toBe(idEnB);
    expect(s.id).not.toBe(idEnA);
    expect(r.texto).not.toContain(`"id":${idEnA}`);
    expect(r.texto).not.toContain(ORG_A);
  });

  it("código inexistente → found:false, sin pista de otros inquilinos", async () => {
    const r = await resolver(EXT_A, { codigo: "NO-EXISTE-XYZ" });
    expect(r.status).toBe(200);
    const d = datosDe(r)!;
    expect(d.found).toBe(false);
    expect(d.sucursal).toBeNull();
  });

  it("distingue mayúsculas: el mismo código en minúsculas no resuelve", async () => {
    const r = await resolver(EXT_A, { codigo: COD.toLowerCase() });
    expect(r.status).toBe(200);
    expect(datosDe(r)!.found).toBe(false);
  });

  const malos: [string, Record<string, unknown>][] = [
    ["ausente", {}],
    ["vacío", { codigo: "" }],
    ["solo espacios", { codigo: "   " }],
    ["de 33 caracteres", { codigo: "X".repeat(33) }],
    ["no es texto", { codigo: 7 }],
    ["con una propiedad extra", { codigo: COD, organizationId: ORG_B }],
    ["con un tenantId", { codigo: COD, tenantId: ORG_B }],
  ];
  for (const [etiqueta, argumentos] of malos) {
    it(`código ${etiqueta} → 400`, async () => {
      expect((await resolver(EXT_A, argumentos)).status).toBe(400);
    });
  }

  it("sin inventario:leer → 403", async () => {
    const r = await pedir(
      "consultar_sucursal_por_codigo",
      sobre({
        argumentos: { codigo: COD },
        permissions: PERMISOS.filter((p) => p !== "inventario:leer"),
      }),
    );
    expect(r.status).toBe(403);
  });

  // ── El resolver NO es la única barrera ──────────────────────────────────────
  //
  // Si lo fuera, bastaría con que el modelo adivinara un id para leer datos de
  // otra organización. Estas dos pruebas afirman que `consultar_alertas` filtra
  // por su cuenta, aunque le llegue un id perfectamente válido pero ajeno.

  it("alertas con un sucursalId AJENO no devuelve nada ni confirma la sede", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: idEnB } }),
    );
    expect(r.status).toBe(200);
    const d = datosDe(r)!;
    expect(d.data).toEqual([]);
    expect(d.total).toBe(0);
    expect(r.texto).not.toContain(`marca ${ORG_B}`);
  });

  it("CONTROL POSITIVO: con su propio sucursalId sí aparece la alerta", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: idEnA } }),
    );
    expect(r.status).toBe(200);
    expect(datosDe(r)!.total).toBe(1);
    expect(r.texto).toContain(`marca ${ORG_A}`);
  });

  // ── Una sede MALFORMADA se rechaza; no se amplía (Bloque 3c) ──────────────
  //
  // Antes, `validar()` descartaba un `sucursalId` inválido y la petición salía
  // SIN filtro de sucursal: la puerta devolvía 200 con las alertas de TODAS las
  // sedes de la organización. Quien preguntaba por una sede recibía el agregado
  // de quince, y nada en la respuesta lo decía.
  //
  // La API sabía rechazarlo —`entero()` lanza 400 con un `sucursalId=0`— pero
  // nunca veía el valor, porque la validación compartida ya lo había borrado.

  it("una sucursalId malformada devuelve 400, no un 200 con datos globales", async () => {
    for (const malo of [0, -1, 1.5, "abc", "0", "", null, true, "1e3"]) {
      const r = await pedir(
        "consultar_alertas",
        sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: malo } }),
      );
      expect(r.status, `aceptó sucursalId=${JSON.stringify(malo)}`).toBe(400);
      // Ni una fila: el rechazo ocurre antes de tocar la base.
      expect(datosDe(r)).toBeNull();
      // Y el mensaje no describe la infraestructura.
      for (const fuga of ["prisma", "SELECT", "organizationId", "/api"]) {
        expect(r.texto).not.toContain(fuga);
      }
    }
  });

  it("y lo inválido NO devuelve más filas que un filtro válido", async () => {
    // La forma directa de fijar "lo malformado no amplía": se compara con la
    // consulta acotada legítima.
    const conFiltro = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: idEnA } }),
    );
    const invalida = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: 0 } }),
    );
    expect(conFiltro.status).toBe(200);
    expect(invalida.status).toBe(400);
    expect(datosDe(invalida)).toBeNull();
  });

  it("CONTROL POSITIVO: omitir la sede sigue siendo una consulta amplia válida", async () => {
    // El arreglo distingue malformado de ausente. Omitirla no es un error: es
    // la pregunta general, y debe seguir respondiendo 200.
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: {} }),
    );
    expect(r.status).toBe(200);
    expect(datosDe(r)).not.toBeNull();
  });

  it("una sucursalId válida sigue filtrando como antes", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { sucursalId: idEnA } }),
    );
    expect(r.status).toBe(200);
    expect(datosDe(r)!.total).toBe(1);
  });
});

// ── H. Conteo real y parcialidad de `consultar_alertas` ──────────────────────
//
// ── Por qué por la PUERTA, y no solo en el servicio ─────────────────────────
//
// Porque el servicio ya tiene su propia suite para el conteo. Lo que aquí hace
// falta demostrar es otra cosa: que `totalCount`, `rowsCount` y `partial`
// sobreviven el viaje. Entre el controlador y el modelo hay dos recortes
// —`recortarSalida` aquí y `recortar` en el cliente de AsistenteIA—, y los dos
// quitan claves por lista. Si alguien añadiera una de estas tres a esas listas,
// el modelo volvería a quedarse sin saber cuántas hay.
//
// La puerta fija `limite: MAX_FILAS`, que son 20. Esa es la condición que
// produjo el fallo real, y es la que se reproduce.

describe("conteo real y parcialidad en consultar_alertas", () => {
  const PREFIJO = "PARCIAL-C7";
  let sede = 0;

  const borrar = async () => {
    for (const org of [ORG_A, ORG_B]) {
      await conTenant(org, async () => {
        await prisma.alerta.deleteMany({ where: { clave: { startsWith: PREFIJO } } });
        await prisma.sucursal.deleteMany({ where: { codigo: "PARCIAL-01" } });
      });
    }
  };

  /** `n` alertas abiertas en la sede, con impactos decrecientes. */
  async function sembrar(n: number, tipo: "STOCK_AGOTADO" | "STOCK_EXCESIVO", marca: string) {
    for (let i = 0; i < n; i++) {
      await prisma.alerta.create({
        data: {
          clave: `${PREFIJO}-${marca}-${i}`,
          tipo,
          severidad: "MEDIA",
          estado: "NUEVA",
          sucursalId: sede,
          causaRaiz: `Sembrada para la prueba de parcialidad, ${i + 1} de ${n}.`,
          accionSugerida: "ninguna, es un fixture",
          impactoEstimado: 10_000 - i,
          unidadesAfectadas: 1,
          evidencia: {},
        },
      });
    }
  }

  beforeAll(async () => {
    await borrar();
    await conTenant(ORG_A, async () => {
      const s = await prisma.sucursal.create({
        data: { codigo: "PARCIAL-01", nombre: "Sede de parcialidad" },
      });
      sede = s.id;
      // 66 y 20: exactamente la proporción de la interacción real.
      await sembrar(66, "STOCK_AGOTADO", "a");
    });
  });

  afterAll(borrar);

  const alertasDe = async (argumentos: Record<string, unknown>) => {
    const r = await pedir("consultar_alertas", sobre({ externalOrgId: EXT_A, argumentos }));
    expect(r.status).toBe(200);
    return (r.json!.datos ?? null) as Record<string, unknown>;
  };

  it("66 alertas con el tope de la puerta: total real 66, página de 20", async () => {
    const d = await alertasDe({ sucursalId: sede });
    expect(d.totalCount).toBe(66);
    expect(d.rowsCount).toBe(20);
    expect(d.partial).toBe(true);
    expect((d.data as unknown[]).length).toBe(20);
  });

  it("`total` ya no es el tamaño de la página", async () => {
    // Es la afirmación que falló delante de una persona: `total` decía 20.
    const d = await alertasDe({ sucursalId: sede });
    expect(d.total).toBe(66);
    expect(d.total).not.toBe(d.rowsCount);
  });

  it("los tres campos sobreviven los dos recortes del camino", async () => {
    const d = await alertasDe({ sucursalId: sede });
    for (const campo of ["totalCount", "rowsCount", "partial"]) {
      expect(Object.keys(d)).toContain(campo);
    }
    // Y lo que sí se recorta sigue recortándose.
    expect(Object.keys(d)).not.toContain("organizationId");
    expect(JSON.stringify(d)).not.toContain("clienteId");
  });

  it("el filtro `tipo` acota el conteo que viaja", async () => {
    await conTenant(ORG_A, () => sembrar(12, "STOCK_EXCESIVO", "b"));
    const agotados = await alertasDe({ sucursalId: sede, tipo: "STOCK_AGOTADO" });
    const excesivos = await alertasDe({ sucursalId: sede, tipo: "STOCK_EXCESIVO" });
    expect(agotados.totalCount).toBe(66);
    expect(excesivos.totalCount).toBe(12);
    // CONTROL POSITIVO del filtro: sin él los dos darían 78.
    expect(excesivos.totalCount).not.toBe(agotados.totalCount);
    expect(excesivos.rowsCount).toBe(12);
    expect(excesivos.partial).toBe(false);
  });

  it("una sede ajena no revela ni filas ni cuántas hay", async () => {
    // Un conteo que atravesara el inquilino sería una fuga aunque las filas no
    // salieran: diría "allá hay 66" sin mostrar ninguna.
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_B, argumentos: { sucursalId: sede } }),
    );
    expect(r.status).toBe(200);
    const d = (r.json!.datos ?? null) as Record<string, unknown>;
    expect(d.totalCount).toBe(0);
    expect(d.rowsCount).toBe(0);
    expect(d.partial).toBe(false);
    expect(d.data).toEqual([]);
  });

  it("sin inventario:leer sigue dando 403, sin contar nada", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({
        externalOrgId: EXT_A,
        argumentos: { sucursalId: sede },
        permissions: PERMISOS.filter((p) => p !== "inventario:leer"),
      }),
    );
    expect(r.status).toBe(403);
    expect(r.texto).not.toContain("totalCount");
  });

  // ── El reparto por tipo, por la puerta ─────────────────────────────────────
  //
  // El servicio ya tiene su suite para los agregados. Lo que falta demostrar
  // aquí es que `countsByType` e `impactByType` sobreviven los dos recortes del
  // camino —`recortarSalida` y el `recortar` del cliente de AsistenteIA—, que quitan
  // claves por lista. Si alguien añadiera una de las dos a esas listas, el
  // modelo volvería a quedarse sin saber de QUÉ son las 66.

  describe("el reparto por tipo llega hasta el modelo", () => {
    beforeAll(async () => {
      // Al fixture de 66 agotados se le añaden dos tipos más, con importes que
      // cruzan el orden de las cantidades: menos sobrestocks, mucho más peso.
      await conTenant(ORG_A, async () => {
        for (const [n, tipo, marca, imp] of [
          [14, "STOCK_CRITICO", "cri", 22_000],
          [22, "STOCK_EXCESIVO", "exc", 869_000],
        ] as const) {
          for (let i = 0; i < n; i++) {
            await prisma.alerta.create({
              data: {
                clave: `${PREFIJO}-${marca}-${i}`,
                tipo,
                severidad: "MEDIA",
                estado: "NUEVA",
                sucursalId: sede,
                causaRaiz: `Sembrada para el reparto por la puerta, ${i + 1} de ${n}.`,
                accionSugerida: "ninguna, es un fixture",
                impactoEstimado: imp,
                unidadesAfectadas: 1,
                evidencia: {},
              },
            });
          }
        }
      });
    });

    it("cuenta cada tipo, y los conteos suman el total", async () => {
      const d = await alertasDe({ sucursalId: sede });
      const c = d.countsByType as Record<string, number>;
      // 66 agotados del fixture base + 14 criticos + 22 excesivos + 12 de otro
      // tipo que la prueba del filtro sembro antes: se afirma la relacion, no
      // un valor absoluto que dependa del orden de ejecucion.
      expect(c.STOCK_CRITICO).toBe(14);
      expect(c.STOCK_EXCESIVO).toBeGreaterThanOrEqual(22);
      expect(c.STOCK_AGOTADO).toBe(66);
      const suma = Object.values(c).reduce((a, b) => a + b, 0);
      expect(suma).toBe(d.totalCount);
    });

    it("CONTROL POSITIVO: los tipos no valen todos lo mismo", async () => {
      // Si el reparto ignorara `tipo`, los tres darian el totalCount y esta
      // prueba caeria.
      const d = await alertasDe({ sucursalId: sede });
      const c = d.countsByType as Record<string, number>;
      expect(c.STOCK_CRITICO).not.toBe(d.totalCount);
      expect(c.STOCK_AGOTADO).not.toBe(d.totalCount);
      expect(new Set(Object.values(c)).size).toBeGreaterThan(1);
    });

    it("`impactByType` viaja con enteros, y revela el sesgo de la página", async () => {
      const d = await alertasDe({ sucursalId: sede });
      const imp = d.impactByType as Record<string, number>;
      for (const v of Object.values(imp)) {
        expect(Number.isInteger(v)).toBe(true);
        expect(Number.isFinite(v)).toBe(true);
      }
      expect(imp.STOCK_CRITICO).toBe(308_000);
      // 22 x 869.000: el tipo con menos alertas de los tres es el que más pesa,
      // que es exactamente por lo que la página se llena de sobrestocks.
      expect(imp.STOCK_EXCESIVO).toBeGreaterThan(imp.STOCK_CRITICO);
    });

    it("los dos mapas sobreviven los dos recortes del camino", async () => {
      const d = await alertasDe({ sucursalId: sede });
      expect(Object.keys(d)).toContain("countsByType");
      expect(Object.keys(d)).toContain("impactByType");
      // Y lo que sí se recorta sigue recortándose.
      expect(Object.keys(d)).not.toContain("organizationId");
      expect(JSON.stringify(d)).not.toContain("clienteId");
    });

    it("un tipo ausente no viaja con cero", async () => {
      const d = await alertasDe({ sucursalId: sede });
      expect(Object.keys(d.countsByType as object)).not.toContain("CUARENTENA_PROLONGADA");
      expect(Object.keys(d.impactByType as object)).not.toContain("MARGEN_BAJO");
    });

    it("el filtro `tipo` colapsa los dos mapas a ese tipo", async () => {
      const d = await alertasDe({ sucursalId: sede, tipo: "STOCK_CRITICO" });
      expect(Object.keys(d.countsByType as object)).toEqual(["STOCK_CRITICO"]);
      expect(Object.keys(d.impactByType as object)).toEqual(["STOCK_CRITICO"]);
      expect((d.countsByType as Record<string, number>).STOCK_CRITICO).toBe(d.totalCount);
    });

    it("una sede ajena no revela el reparto", async () => {
      const r = await pedir(
        "consultar_alertas",
        sobre({ externalOrgId: EXT_B, argumentos: { sucursalId: sede } }),
      );
      expect(r.status).toBe(200);
      const d = (r.json!.datos ?? null) as Record<string, unknown>;
      expect(d.countsByType).toEqual({});
      expect(d.impactByType).toEqual({});
      expect(d.totalCount).toBe(0);
      // Ni los nombres de los tipos que existen al otro lado.
      expect(r.texto).not.toContain("STOCK_CRITICO");
    });

    it("sin permiso, el 403 no lleva agregados", async () => {
      const r = await pedir(
        "consultar_alertas",
        sobre({
          externalOrgId: EXT_A,
          argumentos: { sucursalId: sede },
          permissions: PERMISOS.filter((p) => p !== "inventario:leer"),
        }),
      );
      expect(r.status).toBe(403);
      expect(r.texto).not.toContain("countsByType");
      expect(r.texto).not.toContain("impactByType");
    });
  });
});

// ── I. Conteo real y parcialidad de `consultar_recomendaciones` ──────────────
//
// ── Por qué por la PUERTA, y no sólo en el servicio ─────────────────────────
//
// El servicio ya tiene su suite para el conteo. Lo que aquí hace falta demostrar
// es otra cosa: que `totalCount`, `rowsCount` y `partial` sobreviven el viaje, y
// que `data` sigue siendo un array con sus campos. Entre el controlador y el
// modelo hay dos recortes por lista —`recortarSalida` aquí y `recortar` en el
// cliente de AsistenteIA—, y si alguien añadiera una de estas claves a esas listas, el
// modelo volvería a quedarse sin saber cuántas hay.
//
// La puerta fija `limite: MAX_FILAS`, que son 20. Esa es la condición que
// produciría el mismo "Hay 20" que ya ocurrió con las alertas.

describe("conteo real y parcialidad en consultar_recomendaciones", () => {
  const PREFIJO = "PARCIAL-REC";
  let sede = 0;

  const borrar = async () => {
    for (const org of [ORG_A, ORG_B]) {
      await conTenant(org, async () => {
        await prisma.recomendacion.deleteMany({ where: { clave: { startsWith: PREFIJO } } });
        await prisma.sucursal.deleteMany({ where: { codigo: "PARCIAL-REC-01" } });
      });
    }
  };

  /** `n` recomendaciones abiertas en la sede, con puntuaciones decrecientes. */
  async function sembrar(n: number, tipo: "TRASLADO" | "REPOSICION", marca: string) {
    for (let i = 0; i < n; i++) {
      await prisma.recomendacion.create({
        data: {
          clave: `${PREFIJO}-${marca}-${i}`,
          tipo,
          estado: "NUEVA",
          prioridad: i + 1,
          puntuacion: 1000 - i,
          sucursalDestinoId: sede,
          cantidadSugerida: 10 + i,
          causaRaiz: `Sembrada para la prueba de parcialidad, ${i + 1} de ${n}.`,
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

  beforeAll(async () => {
    await borrar();
    await conTenant(ORG_A, async () => {
      const s = await prisma.sucursal.create({
        data: { codigo: "PARCIAL-REC-01", nombre: "Sede de parcialidad" },
      });
      sede = s.id;
      // 66 y 20: la misma proporción que produjo el fallo en alertas.
      await sembrar(66, "TRASLADO", "a");
    });
  });

  afterAll(borrar);

  const recomendacionesDe = async (argumentos: Record<string, unknown>) => {
    const r = await pedir("consultar_recomendaciones", sobre({ externalOrgId: EXT_A, argumentos }));
    expect(r.status).toBe(200);
    return (r.json!.datos ?? null) as Record<string, unknown>;
  };

  it("66 con el tope de la puerta: total real 66, página de 20", async () => {
    const d = await recomendacionesDe({ sucursalId: sede });
    expect(d.totalCount).toBe(66);
    expect(d.rowsCount).toBe(20);
    expect(d.partial).toBe(true);
    expect((d.data as unknown[]).length).toBe(20);
  });

  it("`total` ya no es el tamaño de la página", async () => {
    // Es la afirmación que falló delante de una persona en el caso de alertas.
    const d = await recomendacionesDe({ sucursalId: sede });
    expect(d.total).toBe(66);
    expect(d.total).not.toBe(d.rowsCount);
  });

  it("`data` sigue siendo un array, con sus campos de negocio", async () => {
    // Es lo que lee `herramientas.ts`, que tipa la respuesta como {data?: []}.
    const d = await recomendacionesDe({ sucursalId: sede });
    expect(Array.isArray(d.data)).toBe(true);
    const fila = (d.data as Record<string, unknown>[])[0];
    expect(fila).toHaveProperty("causaRaiz");
    expect(fila).toHaveProperty("accion");
    expect(fila).toHaveProperty("tipo");
    // Y lo que se recortaba sigue recortándose.
    expect(fila).not.toHaveProperty("clienteId");
    expect(fila).not.toHaveProperty("organizationId");
  });

  it("los tres campos nuevos sobreviven los dos recortes del camino", async () => {
    const d = await recomendacionesDe({ sucursalId: sede });
    for (const campo of ["total", "totalCount", "rowsCount", "partial"]) {
      expect(Object.keys(d)).toContain(campo);
    }
    expect(Object.keys(d)).not.toContain("organizationId");
  });

  it("el filtro `tipo` acota el conteo que viaja", async () => {
    await conTenant(ORG_A, () => sembrar(12, "REPOSICION", "b"));
    const traslados = await recomendacionesDe({ sucursalId: sede, tipo: "TRASLADO" });
    const reposiciones = await recomendacionesDe({ sucursalId: sede, tipo: "REPOSICION" });
    expect(traslados.totalCount).toBe(66);
    expect(reposiciones.totalCount).toBe(12);
    // CONTROL POSITIVO del filtro: sin él los dos darían 78.
    expect(reposiciones.totalCount).not.toBe(traslados.totalCount);
    expect(reposiciones.rowsCount).toBe(12);
    expect(reposiciones.partial).toBe(false);
  });

  it("una sede ajena no revela ni filas ni cuántas hay", async () => {
    // Un conteo que atravesara el inquilino sería una fuga aunque las filas no
    // salieran: diría "allá hay 66" sin mostrar ninguna.
    const r = await pedir(
      "consultar_recomendaciones",
      sobre({ externalOrgId: EXT_B, argumentos: { sucursalId: sede } }),
    );
    expect(r.status).toBe(200);
    const d = (r.json!.datos ?? null) as Record<string, unknown>;
    expect(d.totalCount).toBe(0);
    expect(d.rowsCount).toBe(0);
    expect(d.partial).toBe(false);
    expect(d.data).toEqual([]);
    expect(r.texto).not.toContain("Sembrada para la prueba de parcialidad");
  });

  it("sin inventario:leer sigue dando 403, sin contar nada", async () => {
    const r = await pedir(
      "consultar_recomendaciones",
      sobre({
        externalOrgId: EXT_A,
        argumentos: { sucursalId: sede },
        permissions: PERMISOS.filter((p) => p !== "inventario:leer"),
      }),
    );
    expect(r.status).toBe(403);
    expect(r.texto).not.toContain("totalCount");
  });
});

// ── J. El filtro combinado de tipos, por la puerta ───────────────────────────
//
// ── Qué se demuestra aquí y no en el servicio ───────────────────────────────
//
// El servicio tiene su propia suite para el `where`. Aquí hacen falta otras tres
// cosas: que la lista atraviese la puerta COMO ARRAY sin serializarse, que la
// validación rechace con 400 todo lo que no encaje —y es aquí donde vive el
// control real, porque el validador de AsistenteIA no impone `maxItems`, `minItems`
// ni `maxLength`—, y que el escalar `tipo` siga funcionando igual que siempre.

describe("filtro combinado de tipos en consultar_alertas", () => {
  const PREFIJO = "COMBI-PUERTA";
  let sede = 0;

  const borrar = async () => {
    for (const org of [ORG_A, ORG_B]) {
      await conTenant(org, async () => {
        await prisma.alerta.deleteMany({ where: { clave: { startsWith: PREFIJO } } });
        await prisma.sucursal.deleteMany({ where: { codigo: "COMBI-PUERTA-01" } });
      });
    }
  };

  async function sembrar(
    n: number,
    tipo: "STOCK_AGOTADO" | "STOCK_CRITICO" | "STOCK_EXCESIVO" | "CLIENTE_INACTIVO",
    marca: string,
    impacto: number,
  ) {
    for (let i = 0; i < n; i++) {
      await prisma.alerta.create({
        data: {
          clave: `${PREFIJO}-${marca}-${i}`,
          tipo,
          severidad: "MEDIA",
          estado: "NUEVA",
          sucursalId: sede,
          causaRaiz: `Sembrada para el filtro por la puerta, ${i + 1} de ${n}.`,
          accionSugerida: "ninguna, es un fixture",
          impactoEstimado: impacto - i,
          unidadesAfectadas: 1,
          evidencia: {},
        },
      });
    }
  }

  beforeAll(async () => {
    await borrar();
    await conTenant(ORG_A, async () => {
      const s = await prisma.sucursal.create({
        data: { codigo: "COMBI-PUERTA-01", nombre: "Sede del filtro" },
      });
      sede = s.id;
      await sembrar(26, "STOCK_AGOTADO", "ago", 84_000);
      await sembrar(14, "STOCK_CRITICO", "cri", 22_000);
      await sembrar(22, "STOCK_EXCESIVO", "exc", 869_000);
      await sembrar(3, "CLIENTE_INACTIVO", "cli", 1_120_000);
    });
  });

  afterAll(borrar);

  const alertasDe = async (argumentos: Record<string, unknown>) => {
    const r = await pedir("consultar_alertas", sobre({ externalOrgId: EXT_A, argumentos }));
    expect(r.status).toBe(200);
    return (r.json!.datos ?? null) as Record<string, unknown>;
  };
  const rechazo = (argumentos: Record<string, unknown>) =>
    pedir("consultar_alertas", sobre({ externalOrgId: EXT_A, argumentos }));

  // ── La lista atraviesa la puerta ──────────────────────────────────────────

  it("CONTROL POSITIVO: sin filtro llegan los cuatro tipos", async () => {
    const d = await alertasDe({ sucursalId: sede });
    const c = d.countsByType as Record<string, number>;
    expect(Object.keys(c).sort()).toEqual([
      "CLIENTE_INACTIVO", "STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO",
    ]);
    expect(d.totalCount).toBe(65);
  });

  it("agotado + crítico: 40 en total, y sólo esos dos tipos", async () => {
    const d = await alertasDe({ tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"], sucursalId: sede });
    expect(d.totalCount).toBe(40);
    expect(d.total).toBe(40);
    expect(d.rowsCount).toBe(20);
    expect(d.partial).toBe(true);
    const c = d.countsByType as Record<string, number>;
    expect(c).toEqual({ STOCK_AGOTADO: 26, STOCK_CRITICO: 14 });
  });

  it("sobrestock y cliente inactivo quedan fuera, también del texto", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_A, argumentos: { tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"], sucursalId: sede } }),
    );
    expect(r.status).toBe(200);
    expect(r.texto).not.toContain("STOCK_EXCESIVO");
    expect(r.texto).not.toContain("CLIENTE_INACTIVO");
  });

  it("`impactByType` sólo trae los tipos pedidos", async () => {
    const d = await alertasDe({ tipos: ["STOCK_AGOTADO"], sucursalId: sede });
    expect(Object.keys(d.impactByType as object)).toEqual(["STOCK_AGOTADO"]);
    expect(d.totalCount).toBe(26);
  });

  it("los IDs internos siguen fuera de las filas", async () => {
    const d = await alertasDe({ tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"], sucursalId: sede });
    const fila = (d.data as Record<string, unknown>[])[0];
    for (const prohibido of ["clienteId", "organizationId"]) {
      expect(fila).not.toHaveProperty(prohibido);
    }
  });

  // ── Compatibilidad del escalar ────────────────────────────────────────────

  it("`tipo` escalar sigue funcionando igual", async () => {
    const d = await alertasDe({ tipo: "STOCK_AGOTADO", sucursalId: sede });
    expect(d.totalCount).toBe(26);
    expect(Object.keys(d.countsByType as object)).toEqual(["STOCK_AGOTADO"]);
    expect(Array.isArray(d.data)).toBe(true);
  });

  it("un tipo por lista y el mismo por escalar dan lo mismo", async () => {
    const porLista = await alertasDe({ tipos: ["STOCK_CRITICO"], sucursalId: sede });
    const porEscalar = await alertasDe({ tipo: "STOCK_CRITICO", sucursalId: sede });
    expect(porLista.totalCount).toBe(porEscalar.totalCount);
    expect(porLista.rowsCount).toBe(porEscalar.rowsCount);
  });

  // ── Los rechazos: aquí vive el control real ───────────────────────────────

  const malos: [string, Record<string, unknown>][] = [
    ["lista vacía", { tipos: [] }],
    ["cuatro elementos", { tipos: ["STOCK_AGOTADO", "STOCK_CRITICO", "STOCK_EXCESIVO", "MARGEN_BAJO"] }],
    ["elemento vacío", { tipos: ["STOCK_AGOTADO", ""] }],
    ["elemento de espacios", { tipos: ["   "] }],
    ["elemento de 41 caracteres", { tipos: ["X".repeat(41)] }],
    ["elemento no texto", { tipos: ["STOCK_AGOTADO", 7] }],
    ["elemento nulo", { tipos: [null] }],
    ["tipo desconocido", { tipos: ["STOCK_INVENTADO"] }],
    ["duplicado", { tipos: ["STOCK_AGOTADO", "STOCK_AGOTADO"] }],
    ["no es lista", { tipos: "STOCK_AGOTADO" }],
    ["lista anidada", { tipos: [["STOCK_AGOTADO"]] }],
    ["tipo y tipos juntos", { tipo: "STOCK_AGOTADO", tipos: ["STOCK_CRITICO"] }],
    ["campo no permitido", { tipos: ["STOCK_AGOTADO"], orderBy: "impactoEstimado" }],
    ["intento de where", { tipos: ["STOCK_AGOTADO"], where: "1=1" }],
    ["intento de organización", { tipos: ["STOCK_AGOTADO"], organizationId: ORG_B }],
    ["intento de take", { tipos: ["STOCK_AGOTADO"], take: 9999 }],
  ];

  for (const [etiqueta, argumentos] of malos) {
    it(`${etiqueta} → 400`, async () => {
      const r = await rechazo({ ...argumentos, sucursalId: sede });
      expect(r.status).toBe(400);
    });
  }

  it("un rechazo NO devuelve datos ni conteos", async () => {
    // Filtrar en silencio los valores malos daría un resultado que parece
    // correcto y contesta otra pregunta. Se afirma que no sale nada.
    const r = await rechazo({ tipos: ["STOCK_AGOTADO", "STOCK_INVENTADO"], sucursalId: sede });
    expect(r.status).toBe(400);
    expect(r.texto).not.toContain("totalCount");
    expect(r.texto).not.toContain("countsByType");
    expect(r.texto).not.toContain("Sembrada para el filtro");
  });

  // ── Seguridad ─────────────────────────────────────────────────────────────

  it("una sede ajena con filtro combinado no revela nada", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({ externalOrgId: EXT_B, argumentos: { tipos: ["STOCK_AGOTADO", "STOCK_CRITICO"], sucursalId: sede } }),
    );
    expect(r.status).toBe(200);
    const d = (r.json!.datos ?? null) as Record<string, unknown>;
    expect(d.totalCount).toBe(0);
    expect(d.rowsCount).toBe(0);
    expect(d.data).toEqual([]);
    expect(d.countsByType).toEqual({});
    expect(d.impactByType).toEqual({});
    expect(r.texto).not.toContain("Sembrada para el filtro");
  });

  it("sin inventario:leer sigue dando 403", async () => {
    const r = await pedir(
      "consultar_alertas",
      sobre({
        externalOrgId: EXT_A,
        argumentos: { tipos: ["STOCK_AGOTADO"], sucursalId: sede },
        permissions: PERMISOS.filter((p) => p !== "inventario:leer"),
      }),
    );
    expect(r.status).toBe(403);
    expect(r.texto).not.toContain("totalCount");
  });
});
