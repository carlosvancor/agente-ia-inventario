/**
 * FC-C4 — Prueba end-to-end: AsistenteIA ↔ Agente de Inventario, con inquilino.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * QUÉ RECORRE, DE VERDAD
 * ════════════════════════════════════════════════════════════════════════════
 *
 *   Tool Executor de AsistenteIA (el real, no el handler a mano)
 *     → Permission Manager (el real)
 *       → handler de inventario (cerradura sobre una operación fija)
 *         → cliente interno (URL validada, cabecera de servicio)
 *           → HTTP real sobre loopback
 *             → API interna del Agente (proceso hijo de verdad)
 *               → requireServicio (timingSafeEqual)
 *                 → resolverOrganizacion (correspondencia externa)
 *                   → conTenant + Prisma con extensión de inquilino
 *                     → lectura o simulación autorizada
 *                       → respuesta minimizada
 *                         → auditoría del Agente
 *
 * Nada de eso está simulado. Hay un socket, hay un proceso y hay una base.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * POR QUÉ NO ES UN ARCHIVO `.test.ts`
 * ════════════════════════════════════════════════════════════════════════════
 *
 * `vitest.config.ts` incluye `tests/[**]/*.test.ts`. Si esto se llamara así,
 * la suite de siempre pasaría a depender de que el repositorio de Plataforma
 * exista en la máquina y de que el puerto 3002 esté libre. Se ejecuta a mano:
 *
 *   npx tsx tests/e2e/asistente-agente.e2e.ts
 *
 * ════════════════════════════════════════════════════════════════════════════
 * DATOS, SECRETOS Y LÍMITES
 * ════════════════════════════════════════════════════════════════════════════
 *
 * · Solo `bot_inventario_test`, por `resolveTestDatabaseUrl()`, que exige
 *   sufijo `_test`, host local, puerto 5433 y que no derive de una base
 *   protegida. Si eso falla, aquí no se levanta nada.
 * · El secreto de servicio es EFÍMERO: se genera en memoria, se pasa por el
 *   entorno del hijo -nunca por `argv`, que en Windows lee cualquier proceso
 *   del mismo usuario- y no se imprime jamás.
 * · Las correspondencias externas que se crean son FICTICIAS y viven solo en
 *   `_test`. No son correspondencias reales de ningún cliente.
 * · Las nueve operaciones son de lectura o simulación. Ninguna mueve nada, y
 *   se comprueba con conteos antes y después.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { resolveTestDatabaseUrl } from "../db-url";

// ── Ubicación de los dos repositorios ───────────────────────────────────────

const RAIZ_AGENTE = process.cwd();
if (!existsSync(path.join(RAIZ_AGENTE, "prisma", "schema.prisma"))) {
  throw new Error(
    "Ejecuta este arnés desde la raíz del repositorio del Agente:\n" +
      "  npx tsx tests/e2e/asistente-agente.e2e.ts",
  );
}

const ASISTENTE_IA_SRC =
  process.env.ASISTENTE_IA_SRC ??
  path.resolve(RAIZ_AGENTE, "..", "..", "Plataforma", "apps", "asistente-ia", "src");

if (!existsSync(path.join(ASISTENTE_IA_SRC, "tools", "tool-executor.js"))) {
  console.error(
    "\n⏭  OMITIDA: no se encuentra el código de AsistenteIA.\n" +
      `   Buscado en: ${ASISTENTE_IA_SRC}\n` +
      "   Indica la ruta con ASISTENTE_IA_SRC=<ruta a apps/asistente-ia/src>.\n",
  );
  process.exit(3); // 3 = nada falló, pero nada se comprobó. No es un éxito.
}

// ── La base. Antes que cualquier import de Prisma ───────────────────────────
//
// `src/utils/prisma.ts` construye el cliente al importarse y Prisma lee
// DATABASE_URL en ese instante. Redirigirla después no tendría efecto.

const URL_TEST = resolveTestDatabaseUrl();
process.env.DATABASE_URL = URL_TEST;
process.env.NODE_ENV = "test";

const NOMBRE_BASE = decodeURIComponent(new URL(URL_TEST).pathname.slice(1));

// ── Constantes del escenario ────────────────────────────────────────────────

const PUERTO = Number(process.env.E2E_PORT) || 3002;
const BASE_URL = `http://127.0.0.1:${PUERTO}`;

/** Lo que AsistenteIA cree que es su destino. Loopback, admitido desde FC-C4. */
const URL_INTERNA = `http://127.0.0.1:${PUERTO}`;

const ORG_A = "org-e2e-a";
const ORG_B = "org-e2e-b";
/**
 * Solo para el caso de la correspondencia desactivada.
 *
 * `OrganizacionExterna` lleva `@@unique([organizationId])`: una organizacion
 * interna admite UNA externa. Reutilizar ORG_B devolvia "rechazado" en vez de
 * dejar un vinculo inactivo, que es lo que aqui hace falta probar.
 */
const ORG_C = "org-e2e-c";

/** UUID ficticios de Plataforma. No corresponden a ninguna organización real. */
const EXT_A = randomUUID();
const EXT_B = randomUUID();
const EXT_HUERFANO = randomUUID(); // sin correspondencia: debe dar 404 genérico
const EXT_INACTIVO = randomUUID(); // correspondencia desactivada: 404 también

const USUARIO = randomUUID();

const SKU_EXCL_A = "E2E-SOLO-A";
const SKU_EXCL_B = "E2E-SOLO-B";
/** El mismo SKU en las dos. Un aislamiento que solo funciona con datos
 *  distintos no es un aislamiento. */
const SKU_COMUN = "E2E-COMUN";

/** Efímero, en memoria, nunca impreso, nunca en argv. */
const SECRETO = randomBytes(32).toString("base64url");

// ── Contabilidad de la prueba ───────────────────────────────────────────────

let ok = 0;
let fallos = 0;
const errores: string[] = [];
const latencias: { operacion: string; ms: number }[] = [];

function comprobar(nombre: string, condicion: boolean, detalle = ""): void {
  if (condicion) {
    ok += 1;
    console.log(`  [OK]    ${nombre}`);
  } else {
    fallos += 1;
    errores.push(nombre);
    console.log(`  [FALLO] ${nombre}${detalle ? ` -> ${detalle}` : ""}`);
  }
}

function seccion(titulo: string): void {
  console.log(`\n── ${titulo} ${"─".repeat(Math.max(0, 68 - titulo.length))}`);
}

// ── Arranque ────────────────────────────────────────────────────────────────

let agente: ChildProcess | null = null;
let apagado = false;

/**
 * Apagado garantizado.
 *
 * `kill()` sobre un proceso de Node en Windows no siempre se lleva a los hijos
 * que haya lanzado, así que después va `taskkill /T /F` como red. Es idempotente
 * a propósito: lo llaman el `finally`, los manejadores de señal y el de
 * excepción no capturada, y puede llegar por dos caminos a la vez.
 */
function apagar(): void {
  if (apagado || !agente || agente.pid === undefined) return;
  apagado = true;
  try {
    agente.kill();
  } catch {
    /* ya no estaba */
  }
  try {
    execFileSync("taskkill", ["/PID", String(agente.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } catch {
    // Sale distinto de cero si el proceso ya había terminado. Es lo normal.
  }
}

process.once("exit", apagar);
for (const senal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(senal, () => {
    apagar();
    process.exit(130);
  });
}
process.once("uncaughtException", (e) => {
  apagar();
  console.error("\n💥 Excepción no capturada:", (e as Error).message);
  process.exit(2);
});

async function esperarSalud(intentos = 120): Promise<boolean> {
  for (let i = 0; i < intentos; i++) {
    try {
      const r = await fetch(`${BASE_URL}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (r.ok) return true;
    } catch {
      /* aún no escucha */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ── Programa ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("");
  console.log("  FC-C4 · E2E AsistenteIA ↔ Agente de Inventario");
  console.log(`  base: ${NOMBRE_BASE}  ·  agente: ${BASE_URL}`);
  console.log(`  AsistenteIA desde: ${ASISTENTE_IA_SRC}`);
  console.log("");

  // ══ Preparación de datos ══════════════════════════════════════════════════

  const { prisma } = await import("../../src/utils/prisma");
  const { conTenant, sinTenantPorqueEsGlobal } = await import(
    "../../src/tenancy/contexto"
  );
  const { vincularOrganizacion } = await import(
    "../../src/tenancy/correspondencia"
  );

  seccion("FASE 2 · datos ficticios en _test");

  await sinTenantPorqueEsGlobal(
    "crear las organizaciones del E2E: una organización no pertenece a ninguna",
    async () => {
      for (const [id, nombre] of [
        [ORG_A, "E2E Alpha (ficticia)"],
        [ORG_B, "E2E Beta (ficticia)"],
        [ORG_C, "E2E Gamma (ficticia, solo para el vinculo inactivo)"],
      ] as const) {
        await prisma.organizacion.upsert({
          where: { id },
          update: { activa: true },
          create: { id, nombre },
        });
      }
    },
  );
  comprobar("2.1 Dos organizaciones internas ficticias creadas", true);

  // Correspondencias ficticias. Se usa el núcleo probado, no el CLI: su
  // guardián no admite `_test` (ver informe). No son correspondencias reales.
  const vinculos = [];
  for (const [ext, org] of [
    [EXT_A, ORG_A],
    [EXT_B, ORG_B],
    [EXT_INACTIVO, ORG_C],
  ] as const) {
    vinculos.push(
      await vincularOrganizacion({
        proveedor: "plataforma",
        externalOrgId: ext,
        organizationId: org,
        confirmado: true,
      }),
    );
  }
  comprobar(
    "2.2 Tres correspondencias ficticias creadas en _test",
    vinculos.every((v) => v.resultado === "creado"),
    vinculos.map((v) => v.resultado).join(", "),
  );

  // La tercera se desactiva: sirve para comprobar que una correspondencia
  // inactiva es indistinguible de una que no existe.
  await sinTenantPorqueEsGlobal("desactivar una correspondencia", async () => {
    await prisma.organizacionExterna.update({
      where: {
        proveedor_externalId: { proveedor: "plataforma", externalId: EXT_INACTIVO },
      },
      data: { activa: false },
    });
  });
  comprobar("2.3 Una correspondencia queda desactivada a propósito", true);

  // Datos por organización.
  const ids: Record<string, { sucA: number; sucB: number; excl: number; comun: number }> =
    {};

  for (const [org, skuExcl] of [
    [ORG_A, SKU_EXCL_A],
    [ORG_B, SKU_EXCL_B],
  ] as const) {
    await conTenant(org, async () => {
      const sucA = await prisma.sucursal.upsert({
        where: { organizationId_codigo: { organizationId: org, codigo: "E2E-01" } },
        update: {},
        create: { codigo: "E2E-01", nombre: "Sede E2E 1", ciudad: "Ciudad Ficticia" },
      });
      const sucB = await prisma.sucursal.upsert({
        where: { organizationId_codigo: { organizationId: org, codigo: "E2E-02" } },
        update: {},
        create: { codigo: "E2E-02", nombre: "Sede E2E 2", ciudad: "Ciudad Ficticia" },
      });

      const excl = await prisma.producto.upsert({
        where: { organizationId_sku: { organizationId: org, sku: skuExcl } },
        update: {},
        create: {
          sku: skuExcl,
          nombre: `Exclusivo de ${org}`,
          precio: 125.0,
          costo: 100.0,
        },
      });
      const comun = await prisma.producto.upsert({
        where: { organizationId_sku: { organizationId: org, sku: SKU_COMUN } },
        update: {},
        create: {
          sku: SKU_COMUN,
          nombre: `Comun visto por ${org}`,
          precio: 60.0,
          costo: 48.0,
        },
      });

      // Desequilibrio deliberado entre sedes: da algo que simular.
      for (const [prod, sA, sB] of [
        [excl.id, 0, 80],
        [comun.id, 3, 45],
      ] as const) {
        for (const [suc, cant] of [
          [sucA.id, sA],
          [sucB.id, sB],
        ] as const) {
          const ya = await prisma.inventario.findFirst({
            where: { productoId: prod, sucursalId: suc },
          });
          if (ya) {
            await prisma.inventario.update({
              where: { id: ya.id },
              data: { cantidad: cant },
            });
          } else {
            await prisma.inventario.create({
              data: { productoId: prod, sucursalId: suc, cantidad: cant },
            });
          }
        }
      }

      await prisma.alerta.upsert({
        where: { organizationId_clave: { organizationId: org, clave: `e2e-alerta-${org}` } },
        update: {},
        create: {
          clave: `e2e-alerta-${org}`,
          tipo: "STOCK_AGOTADO",
          severidad: "CRITICA",
          productoId: excl.id,
          sucursalId: sucA.id,
          causaRaiz: `Sin existencias en la sede 1 (${org})`,
          accionSugerida: "Trasladar desde la sede 2",
          impactoEstimado: 1000,
          unidadesAfectadas: 10,
          evidencia: { origen: "e2e", organizacion: org },
        },
      });

      await prisma.recomendacion.upsert({
        where: { organizationId_clave: { organizationId: org, clave: `e2e-reco-${org}` } },
        update: {},
        create: {
          clave: `e2e-reco-${org}`,
          tipo: "TRASLADO",
          prioridad: 1,
          puntuacion: 0.9,
          productoId: excl.id,
          sucursalOrigenId: sucB.id,
          sucursalDestinoId: sucA.id,
          cantidadSugerida: 20,
          causaRaiz: `Desequilibrio entre sedes (${org})`,
          accion: "Trasladar 20 unidades",
          siNoSeActua: "Se pierden ventas",
          alternativas: "Reponer al proveedor",
          impactoEstimado: 1000,
          valorEstimado: 1200,
          confianza: "ALTA",
          evidencia: { origen: "e2e", organizacion: org },
        },
      });

      ids[org] = { sucA: sucA.id, sucB: sucB.id, excl: excl.id, comun: comun.id };
    });
  }
  comprobar("2.4 Datos distinguibles por organización creados", true);
  comprobar(
    "2.5 El SKU común existe en las dos, con id distinto",
    ids[ORG_A].comun !== ids[ORG_B].comun,
  );

  // Línea base de los modelos que una simulación no puede tocar.
  const contar = async (org: string) =>
    conTenant(org, async () => ({
      inventario: await prisma.inventario.count(),
      movimientos: await prisma.movimientoInventario.count(),
      traslados: await prisma.traslado.count(),
      compras: await prisma.ordenCompra.count(),
      ejecuciones: await prisma.auditoriaEjecucion.count(),
      consultas: await prisma.auditoriaConsulta.count(),
      unidades:
        (
          await prisma.inventario.aggregate({ _sum: { cantidad: true } })
        )._sum.cantidad ?? 0,
    }));

  const baseA = await contar(ORG_A);
  const baseB = await contar(ORG_B);
  console.log(
    `  línea base A: inv=${baseA.inventario} mov=${baseA.movimientos} tras=${baseA.traslados} oc=${baseA.compras} uds=${baseA.unidades}`,
  );
  console.log(
    `  línea base B: inv=${baseB.inventario} mov=${baseB.movimientos} tras=${baseB.traslados} oc=${baseB.compras} uds=${baseB.unidades}`,
  );

  // ══ Levantar el Agente ════════════════════════════════════════════════════

  seccion("FASE 3 · levantar el Agente (proceso hijo real)");

  const tsxCli = path.join(RAIZ_AGENTE, "node_modules", "tsx", "dist", "cli.mjs");
  agente = spawn(process.execPath, [tsxCli, "src/index.ts"], {
    cwd: RAIZ_AGENTE,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(PUERTO),
      DATABASE_URL: URL_TEST,
      // El secreto viaja por el entorno del hijo. Nunca por argv.
      INVENTARIO_SERVICE_SECRET: SECRETO,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let salidaAgente = "";
  agente.stdout?.on("data", (d) => (salidaAgente += String(d)));
  agente.stderr?.on("data", (d) => (salidaAgente += String(d)));

  const vivo = await esperarSalud();
  comprobar("3.1 El Agente responde /health", vivo);
  if (!vivo) {
    console.error(salidaAgente.slice(-1500));
    throw new Error("el Agente no arrancó");
  }
  comprobar(
    "3.2 El Agente escucha solo en loopback",
    /127\.0\.0\.1/.test(salidaAgente),
  );
  comprobar(
    "3.3 El secreto efímero NO aparece en la salida del Agente",
    !salidaAgente.includes(SECRETO),
  );

  // ══ Componer AsistenteIA, como lo compone producción ═══════════════════════════

  seccion("FASE 3 · componer AsistenteIA (Executor y Permission Manager reales)");

  const requerir = createRequire(path.join(ASISTENTE_IA_SRC, "index.js"));
  const { createInventarioClient } = requerir("./clients/inventario-client.js");
  const { crearHandlersInventario, definicionesHerramientas } = requerir(
    "./handlers/inventario.js",
  );
  const { createToolRegistry } = requerir("./tools/tool-registry.js");
  const { createHandlerRegistry } = requerir("./tools/handler-registry.js");
  const { createToolExecutor } = requerir("./tools/tool-executor.js");
  const { createPermissionManager } = requerir(
    "./permissions/permission-manager.js",
  );
  const { OPERACIONES } = requerir("./tools/inventario-catalogo.js");

  const cliente = createInventarioClient({
    env: {
      INVENTARIO_INTERNAL_URL: URL_INTERNA,
      INVENTARIO_SERVICE_SECRET: SECRETO,
    },
  });
  const estado = cliente.estado();
  comprobar(
    "3.4 El cliente acepta la URL de loopback y queda disponible",
    estado.disponible === true,
    estado.motivo || "",
  );

  const toolRegistry = createToolRegistry();
  const handlerRegistry = createHandlerRegistry();
  const handlers = crearHandlersInventario({ cliente });
  for (const [nombre, fn] of Object.entries(handlers)) {
    handlerRegistry.registerHandler(nombre, fn as never);
  }
  for (const definicion of definicionesHerramientas()) {
    toolRegistry.registerTool(definicion);
  }
  handlerRegistry.freeze();

  const permissionManager = createPermissionManager();
  const executor = createToolExecutor({
    handlerRegistry,
    defaultTimeoutMs: 15000,
  });

  comprobar(
    "3.5 Las nueve herramientas quedan registradas",
    toolRegistry.listTools().length === 9,
    `registradas=${toolRegistry.listTools().length}`,
  );

  /**
   * Ejecuta una operación por el camino completo de AsistenteIA.
   *
   * Pasa por `authorize()` y por `execute()`. En ningún momento se llama al
   * handler directamente: si el Permission Manager deniega, el Executor no
   * llega a resolverlo.
   */
  async function invocar(
    operacion: string,
    externo: string,
    args: Record<string, unknown> = {},
    permisos?: string[],
  ): Promise<{ autorizado: boolean; razon?: string; resultado?: any; ms: number }> {
    const toolId = `inventario.${operacion}`;
    const toolConfig = toolRegistry.getTool(toolId);
    const requestContext = {
      organizationId: externo,
      userId: USUARIO,
      permissions: permisos ?? [OPERACIONES[operacion].permiso],
    };
    const autorizacion = permissionManager.authorize(requestContext, toolConfig);
    if (!autorizacion.authorized) {
      return { autorizado: false, razon: autorizacion.reason, ms: 0 };
    }
    const r = await executor.execute({
      toolConfig,
      authorization: autorizacion,
      args,
      requestContext,
    });
    latencias.push({ operacion, ms: r.latencyMs });
    return { autorizado: true, resultado: r.result, ms: r.latencyMs };
  }

  // ══ Las nueve operaciones ═════════════════════════════════════════════════

  seccion("FASE 3 · las nueve operaciones, como organización A");

  const ARGS: Record<string, Record<string, unknown>> = {
    buscar_producto: { texto: SKU_EXCL_A },
    consultar_stock: { sku: SKU_EXCL_A },
    consultar_resumen_inventario: {},
    consultar_alertas: {},
    consultar_recomendaciones: {},
    simular_traslados: {},
    simular_reposicion: {},
    listar_pendientes_aprobacion: {},
    consultar_auditoria: {},
  };

  const resultadosA: Record<string, any> = {};
  const correlaciones: string[] = [];

  for (const operacion of Object.keys(OPERACIONES)) {
    const r = await invocar(operacion, EXT_A, ARGS[operacion]);
    resultadosA[operacion] = r.resultado;
    const res = r.resultado;
    comprobar(
      `3.6 ${operacion}: autorizada y correcta`,
      r.autorizado && res && res.ok === true,
      r.autorizado ? `error=${res && res.error}` : `denegada: ${r.razon}`,
    );
    if (res && res.correlationId) correlaciones.push(res.correlationId);
    // El cliente devuelve el cuerpo del Agente TAL CUAL en `datos`, y ese
    // cuerpo es a su vez un sobre {ok, datos, meta}. Queda afirmado aqui para
    // que un cambio de forma al otro lado se vea en esta prueba y no en una
    // conversacion con una persona.
    const d = res && res.datos;
    comprobar(
      `3.7b ${operacion}: el sobre del Agente llega con su forma`,
      !!d && typeof d === "object" && !Array.isArray(d) && "ok" in d && "datos" in d,
      d ? `claves=[${Object.keys(d).join(",")}]` : "sin datos",
    );
    const texto = JSON.stringify(res ?? {});
    comprobar(
      `3.7 ${operacion}: la respuesta no filtra nada interno`,
      !texto.includes("organizationId") &&
        !texto.includes("actorEmail") &&
        !texto.includes(SECRETO) &&
        !texto.includes("127.0.0.1") &&
        !/"stack"/.test(texto),
    );
  }

  comprobar(
    "3.8 Cada llamada llevó un correlationId propio y bien formado",
    correlaciones.length === 9 &&
      new Set(correlaciones).size === 9 &&
      correlaciones.every((c) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(c),
      ),
    `distintos=${new Set(correlaciones).size}`,
  );

  // ══ Aislamiento ═══════════════════════════════════════════════════════════

  seccion("FASE 3 · aislamiento A ↔ B");

  const filasDe = (r: any): any[] => {
    // El cliente mete el cuerpo ENTERO del Agente en `datos`, y ese cuerpo es
    // a su vez un sobre `{ok, datos, meta}`. Asi que la carga util real esta
    // un nivel mas abajo. Queda anotado en el informe como aspereza del
    // contrato, no como fallo: no pierde datos ni filtra nada.
    const sobre = r && r.datos;
    const d = sobre && typeof sobre === "object" && "datos" in sobre ? sobre.datos : sobre;
    if (!d) return [];
    if (Array.isArray(d)) return d;
    for (const k of ["productos", "items", "data", "resultados", "alertas", "recomendaciones", "ejecuciones", "traslados", "stock"]) {
      if (Array.isArray(d[k])) return d[k];
    }
    return [];
  };

  const aBuscaA = await invocar("buscar_producto", EXT_A, { texto: SKU_EXCL_A });
  const aBuscaB = await invocar("buscar_producto", EXT_A, { texto: SKU_EXCL_B });
  const bBuscaB = await invocar("buscar_producto", EXT_B, { texto: SKU_EXCL_B });
  const bBuscaA = await invocar("buscar_producto", EXT_B, { texto: SKU_EXCL_A });

  comprobar(
    "4.1 A encuentra su SKU exclusivo",
    filasDe(aBuscaA.resultado).some((p) => p.sku === SKU_EXCL_A),
  );
  comprobar(
    "4.2 A NO encuentra el SKU exclusivo de B",
    filasDe(aBuscaB.resultado).every((p) => p.sku !== SKU_EXCL_B),
  );
  comprobar(
    "4.3 B encuentra su SKU exclusivo",
    filasDe(bBuscaB.resultado).some((p) => p.sku === SKU_EXCL_B),
  );
  comprobar(
    "4.4 B NO encuentra el SKU exclusivo de A",
    filasDe(bBuscaA.resultado).every((p) => p.sku !== SKU_EXCL_A),
  );

  const aComun = await invocar("consultar_stock", EXT_A, { sku: SKU_COMUN });
  const bComun = await invocar("consultar_stock", EXT_B, { sku: SKU_COMUN });
  const textoA = JSON.stringify(aComun.resultado ?? {});
  const textoB = JSON.stringify(bComun.resultado ?? {});
  // Cada organizacion nombro su producto comun de forma distinta, asi que la
  // respuesta tiene que traer el suyo y NO el del vecino. Comparar solo que
  // las dos respuestas difieren seria mas debil: podrian diferir por el id.
  comprobar(
    "4.5 El SKU común devuelve el producto de cada quien, no el del otro",
    aComun.resultado?.ok === true &&
      bComun.resultado?.ok === true &&
      textoA.includes(`Comun visto por ${ORG_A}`) &&
      !textoA.includes(`Comun visto por ${ORG_B}`) &&
      textoB.includes(`Comun visto por ${ORG_B}`) &&
      !textoB.includes(`Comun visto por ${ORG_A}`),
    `A=${textoA.slice(0, 140)}`,
  );
  comprobar(
    "4.6 A ve solo su alerta; B solo la suya",
    JSON.stringify(resultadosA.consultar_alertas ?? {}).includes(`e2e-alerta-${ORG_A}`) &&
      !JSON.stringify(resultadosA.consultar_alertas ?? {}).includes(`e2e-alerta-${ORG_B}`),
  );

  const bAlertas = await invocar("consultar_alertas", EXT_B);
  comprobar(
    "4.7 Y en sentido inverso",
    JSON.stringify(bAlertas.resultado ?? {}).includes(`e2e-alerta-${ORG_B}`) &&
      !JSON.stringify(bAlertas.resultado ?? {}).includes(`e2e-alerta-${ORG_A}`),
  );

  // ══ Simulaciones: nada se mueve ═══════════════════════════════════════════

  seccion("FASE 3 · simulaciones y no mutación");

  const antesA = await contar(ORG_A);
  const antesB = await contar(ORG_B);

  const simT = await invocar("simular_traslados", EXT_A);
  const simR = await invocar("simular_reposicion", EXT_A);
  comprobar("5.1 simular_traslados responde ok", simT.resultado?.ok === true);
  comprobar("5.2 simular_reposicion responde ok", simR.resultado?.ok === true);

  const despuesA = await contar(ORG_A);
  const despuesB = await contar(ORG_B);

  for (const [campo, etiqueta] of [
    ["inventario", "Inventario"],
    ["movimientos", "MovimientoInventario"],
    ["traslados", "Traslado"],
    ["compras", "OrdenCompra"],
    ["unidades", "unidades totales"],
  ] as const) {
    comprobar(
      `5.3 ${etiqueta} no cambió en A`,
      (antesA as any)[campo] === (despuesA as any)[campo],
      `antes=${(antesA as any)[campo]} despues=${(despuesA as any)[campo]}`,
    );
  }
  comprobar(
    "5.4 Tampoco cambió nada en B, que ni siquiera participó",
    antesB.inventario === despuesB.inventario &&
      antesB.movimientos === despuesB.movimientos &&
      antesB.traslados === despuesB.traslados &&
      antesB.compras === despuesB.compras &&
      antesB.unidades === despuesB.unidades,
  );
  comprobar(
    "5.5 Lo único que creció fue la auditoría del Agente",
    despuesA.ejecuciones >= antesA.ejecuciones &&
      despuesA.consultas > antesA.consultas,
    `ejec ${antesA.ejecuciones}→${despuesA.ejecuciones}, consultas ${antesA.consultas}→${despuesA.consultas}`,
  );

  // ══ Negaciones ════════════════════════════════════════════════════════════

  seccion("FASE 3 · negaciones");

  // La misma forma que construye el cliente de AsistenteIA. Escribirla a mano con
  // otras claves daba un 400 -- correcto, porque la lista de claves del cuerpo
  // es cerrada, pero entonces la prueba no estaba probando lo que decia.
  const cuerpo = (ext: string) =>
    JSON.stringify({
      proveedor: "plataforma",
      externalOrgId: ext,
      actor: { userId: USUARIO },
      permissions: ["inventario:leer"],
      correlationId: randomUUID(),
      argumentos: { texto: SKU_EXCL_A },
    });

  // 1. Secreto incorrecto → 401, por HTTP directo.
  const r401 = await fetch(`${BASE_URL}/internal/v1/inventario/buscar_producto`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Servicio-Auth": randomBytes(32).toString("base64url"),
    },
    body: cuerpo(EXT_A),
    signal: AbortSignal.timeout(5000),
  });
  comprobar("6.1 Secreto incorrecto → 401", r401.status === 401, `status=${r401.status}`);

  // 2. Sin cabecera → 401 también.
  const rSin = await fetch(`${BASE_URL}/internal/v1/inventario/buscar_producto`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: cuerpo(EXT_A),
    signal: AbortSignal.timeout(5000),
  });
  comprobar("6.2 Sin cabecera de servicio → 401", rSin.status === 401, `status=${rSin.status}`);

  // 3. Correspondencia inexistente e inactiva → el MISMO 404 genérico.
  const pedir = (ext: string) =>
    fetch(`${BASE_URL}/internal/v1/inventario/buscar_producto`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Servicio-Auth": SECRETO },
      body: cuerpo(ext),
      signal: AbortSignal.timeout(5000),
    });

  const rHuerfano = await pedir(EXT_HUERFANO);
  const rInactivo = await pedir(EXT_INACTIVO);
  const tHuerfano = await rHuerfano.text();
  const tInactivo = await rInactivo.text();
  comprobar("6.3 Correspondencia inexistente → 404", rHuerfano.status === 404, `status=${rHuerfano.status}`);
  comprobar("6.4 Correspondencia inactiva → 404", rInactivo.status === 404, `status=${rInactivo.status}`);
  comprobar(
    "6.5 Los dos 404 son indistinguibles",
    tHuerfano === tInactivo,
  );
  comprobar(
    "6.6 El 404 no dice si la organización existe",
    !tHuerfano.includes(ORG_A) && !tHuerfano.includes(ORG_B) && !tHuerfano.includes(EXT_HUERFANO),
  );

  // 4. Permiso ausente → denegado ANTES de salir a la red.
  const sinPermiso = await invocar("consultar_auditoria", EXT_A, {}, ["inventario:leer"]);
  comprobar(
    "6.7 Permiso ausente → denegado por AsistenteIA, sin llegar al Agente",
    sinPermiso.autorizado === false,
    sinPermiso.razon ?? "",
  );
  const sinNinguno = await invocar("buscar_producto", EXT_A, { texto: "x" }, []);
  comprobar("6.8 Sin permiso alguno → denegado", sinNinguno.autorizado === false);

  // 5. toolId desconocido.
  // getTool() LANZA para un identificador desconocido, no devuelve nulo. Que
  // falle ruidosamente es lo correcto; lo que no valia era esta prueba, que
  // esperaba un nulo y tumbaba el arnes entero.
  let toolDesconocidoRechazado = false;
  try {
    const t = toolRegistry.getTool("inventario.vender");
    toolDesconocidoRechazado = t === null || t === undefined;
  } catch {
    toolDesconocidoRechazado = true;
  }
  comprobar("6.9 Un toolId desconocido no existe en el registro", toolDesconocidoRechazado);

  // 6. Operación mutante: no registrada y no invocable por la puerta interna.
  const { PROHIBIDAS } = requerir("./tools/inventario-catalogo.js");
  comprobar(
    "6.10 Ninguna operación mutante está registrada",
    PROHIBIDAS.every((p: string) => !Object.keys(OPERACIONES).includes(p)),
  );
  const rMutante = await fetch(`${BASE_URL}/internal/v1/inventario/vender`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Servicio-Auth": SECRETO },
    body: cuerpo(EXT_A),
    signal: AbortSignal.timeout(5000),
  });
  comprobar(
    "6.11 El Agente tampoco expone una operación mutante",
    rMutante.status === 404,
    `status=${rMutante.status}`,
  );

  // 7. requestContext sin organizationId → rechazo previo a la red.
  let rechazoPrevio = false;
  try {
    const tc = toolRegistry.getTool("inventario.buscar_producto");
    const rc = { userId: USUARIO, permissions: ["inventario:leer"] } as any;
    const auth = permissionManager.authorize(rc, tc);
    if (!auth.authorized) rechazoPrevio = true;
    else await executor.execute({ toolConfig: tc, authorization: auth, args: { texto: "x" }, requestContext: rc });
  } catch {
    rechazoPrevio = true;
  }
  comprobar("6.12 requestContext sin organizationId → rechazado antes de la red", rechazoPrevio);

  // ══ Actor humano y auditoría ══════════════════════════════════════════════

  seccion("FASE 3 · actor humano y auditoría");

  const consultas = await conTenant(ORG_A, () =>
    prisma.auditoriaConsulta.findMany({
      orderBy: { id: "desc" },
      take: 40,
    }),
  );
  comprobar("7.1 La auditoría del Agente registró las consultas", consultas.length > 0);
  comprobar(
    "7.2 El actor humano quedó anotado como plataforma:<userId>",
    consultas.some((c: any) => String(c.actorEmail ?? "").includes(`plataforma:${USUARIO}`)),
  );
  const correlacionadas = consultas.filter((c: any) =>
    correlaciones.includes(String(c.correlationId ?? "")),
  );
  comprobar(
    "7.3 El correlationId de AsistenteIA llegó hasta la auditoría",
    correlacionadas.length > 0,
    `coincidencias=${correlacionadas.length}`,
  );
  comprobar(
    "7.4 Toda consulta auditada pertenece a la organización A",
    consultas.every((c: any) => c.organizationId === ORG_A),
  );
}

// ── Ejecución con limpieza garantizada ──────────────────────────────────────

(async () => {
  let codigo = 0;
  try {
    await main();
  } catch (e) {
    fallos += 1;
    console.error("\n💥 " + (e as Error).message);
    codigo = 2;
  } finally {
    apagar();

    // Limpieza: solo lo que este arnés creó, y solo en `_test`.
    try {
      const { prisma } = await import("../../src/utils/prisma");
      const { conTenant, sinTenantPorqueEsGlobal } = await import(
        "../../src/tenancy/contexto"
      );
      for (const org of [ORG_A, ORG_B]) {
        await conTenant(org, async () => {
          await prisma.auditoriaConsulta.deleteMany({});
          await prisma.auditoriaEjecucion.deleteMany({});
          await prisma.recomendacion.deleteMany({});
          await prisma.alerta.deleteMany({});
          await prisma.movimientoInventario.deleteMany({});
          await prisma.traslado.deleteMany({});
          await prisma.inventario.deleteMany({});
          await prisma.producto.deleteMany({});
          await prisma.sucursal.deleteMany({});
        });
      }
      await sinTenantPorqueEsGlobal("retirar el escenario E2E", async () => {
        await prisma.organizacionExterna.deleteMany({
          where: { externalId: { in: [EXT_A, EXT_B, EXT_INACTIVO] } },
        });
        await prisma.organizacion.deleteMany({
          where: { id: { in: [ORG_A, ORG_B, ORG_C] } },
        });
      });
      const quedan = await sinTenantPorqueEsGlobal("comprobar limpieza", () =>
        prisma.organizacionExterna.count({
          where: { externalId: { in: [EXT_A, EXT_B, EXT_INACTIVO] } },
        }),
      );
      console.log(
        `\n  limpieza: correspondencias ficticias restantes = ${quedan}`,
      );
      await prisma.$disconnect();
    } catch (e) {
      console.error("  ⚠ limpieza incompleta:", (e as Error).message);
      codigo = codigo || 2;
    }

    // Latencias agregadas. Nunca un secreto, nunca una URL.
    if (latencias.length > 0) {
      const ms = latencias.map((l) => l.ms).sort((a, b) => a - b);
      const suma = ms.reduce((a, b) => a + b, 0);
      console.log(
        `  latencia: n=${ms.length} min=${ms[0].toFixed(1)}ms ` +
          `mediana=${ms[Math.floor(ms.length / 2)].toFixed(1)}ms ` +
          `max=${ms[ms.length - 1].toFixed(1)}ms ` +
          `media=${(suma / ms.length).toFixed(1)}ms`,
      );
    }

    console.log(`\n  RESULTADO: ${ok} OK / ${fallos} fallos`);
    if (errores.length) console.log("  fallaron: " + errores.join(" | "));
    process.exit(codigo || (fallos === 0 ? 0 : 1));
  }
})();
