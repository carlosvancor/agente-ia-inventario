/**
 * Rutas HTTP de inventario v1.
 *
 * Montaje esperado en src/index.ts:
 *
 *   import { createInventoryRouter } from "./api/inventory.routes";
 *   app.use("/api/v1/inventory", createInventoryRouter(inventoryRepository));
 *
 * El router no conoce el origen de datos: recibe un InventoryRepository ya
 * construido, de modo que cambiar de MotorReglas HTTP a SQL directo no lo afecta.
 */

import { Router } from "express";
import { InventoryController } from "./inventory.controller";
import type { InventoryRepository } from "../data/inventory.repository";
import {
  requireAuth,
  requireRole,
  type RolConocido,
} from "../middlewares/auth.middleware";

/**
 * Quién puede leer inventario v1.
 *
 * ── Por qué los cuatro roles y no una lista más corta ────────────────────────
 *
 * El rol mínimo de lectura de inventario en este proyecto es "cualquier cuenta
 * con un rol conocido": `inventory.routes.ts` deja `/buscar` y `/stock/:sku`
 * sin comprobación de rol, y no hay ninguna razón para que ver existencias sea
 * más restrictivo aquí que allí. VENDEDOR necesita saber qué hay para vender y
 * COMPRAS para reponer.
 *
 * Entonces, ¿por qué no dejarlo solo en `requireAuth`? Porque `requireRole`
 * compara el rol del token contra esta lista, y un token puede llevar un rol
 * que ya no existe en la tabla `Rol` —el propio middleware lo documenta: el rol
 * viaja firmado y no se reconsulta durante las ocho horas que dura el token—.
 * Con la lista, una cuenta a la que se le retiró el rol deja de leer inventario
 * en cuanto renueve; sin ella, seguiría entrando con cualquier cadena.
 *
 * Es una lista de roles VÁLIDOS, no un privilegio: no restringe a nadie que
 * hoy pueda leer.
 */
const ROLES_LECTURA: RolConocido[] = ["ADMIN", "AGENTE", "COMPRAS", "VENDEDOR"];

/**
 * Inyección por constructor: cada llamada produce un router independiente. Es
 * la vía recomendada — permite montar el mismo router con un repositorio
 * distinto en tests sin tocar módulos globales.
 *
 * ── La autenticación vive AQUÍ, no en el punto de montaje ────────────────────
 *
 * Podría ponerse en `src/index.ts` junto al `app.use`. No se hace, y la razón
 * es la misma que `operaciones.routes.ts` da para su `router.use(requireAuth)`:
 * así una ruta nueva nace protegida en vez de depender de que quien la añada se
 * acuerde. Aquí pesa además otro motivo — este router se exporta como fábrica y
 * está pensado para montarse en varios sitios (el propio smoke lo monta en una
 * app aparte). Si la protección viviera en el montaje, cada montaje nuevo
 * empezaría abierto, y el que se olvidara no daría ningún síntoma.
 *
 * Consecuencia buscada: no existe forma de montar este router sin sesión.
 */
export const createInventoryRouter = (
  repository: InventoryRepository,
): Router => {
  const router = Router();
  const controller = new InventoryController(repository);

  // Sin token válido → 401. Con sesión válida y rol fuera de la lista → 403.
  router.use(requireAuth, requireRole(...ROLES_LECTURA));

  // ── 409 mientras el origen no sepa de organizaciones (FC-B) ────────────────
  //
  // Estos seis no leen del Prisma local: los sirve `createMotorReglasDataSource()`
  // por HTTP desde MotorReglas. Son "dos universos de datos distintos", como dice
  // el montaje en index.ts, y la consecuencia es concreta: **ningún `where` de
  // Prisma los alcanza**, así que la extensión de tenancy no los protege.
  //
  // MotorReglas no conoce organizaciones y FC-B no autoriza tocar Plataforma. Deja
  // dos salidas: servirlos como hasta ahora —los mismos datos a todos los
  // clientes, que es una fuga entre inquilinos— o cerrarlos hasta que su origen
  // sepa a quién pertenece cada fila.
  //
  // Se cierran. Un 409 dice "esto no está disponible en esta configuración", que
  // es la verdad; un 200 con datos de otro cliente no tiene arreglo después.
  // Se levanta en FC-C, cuando el Agente se integre con Plataforma y el origen
  // pase a ser consciente de la organización.
  router.use((_req, res) => {
    res.status(409).json({
      error: "tenancy_no_soportada",
      detalle:
        "Este endpoint lee de MotorReglas, que todavía no distingue organizaciones. " +
        "Disponible cuando su origen sea consciente del inquilino.",
    });
  });

  // Colecciones.
  router.get("/status", controller.getStatus);
  router.get("/low-stock", controller.getLowStock);
  router.get("/risk", controller.getRisk);
  router.get("/transfers", controller.getTransfers);

  // Agregado.
  router.get("/summary", controller.getSummary);

  // Detalle por SKU en todas sus sucursales.
  router.get("/skus/:sku", controller.getSkuDetail);

  return router;
};

/**
 * Alternativa con instancia única, para quien prefiera un singleton importable
 * en lugar de inyectar en cada montaje:
 *
 *   // src/api/inventory.container.ts
 *   import { InventoryRepositoryImpl } from "../data/inventory.repository";
 *   import { motorreglasDataSource } from "../data/motorreglas.datasource";
 *
 *   export const inventoryRepository = new InventoryRepositoryImpl(
 *     motorreglasDataSource,
 *   );
 *
 *   // src/index.ts
 *   app.use("/api/v1/inventory", createInventoryRouter(inventoryRepository));
 *
 * Se prefiere la inyección explícita: el singleton acopla el arranque de la app
 * al origen concreto y complica sustituirlo en tests.
 */

export default createInventoryRouter;
