import { describe, expect, it } from "vitest";
import type { Response } from "express";
import {
  requireAuth,
  requireRole,
  type AuthRequest,
} from "../src/middlewares/auth.middleware";
import { signToken } from "../src/utils/auth";
import { LIMITES_OPERATIVOS } from "../src/services/lib/limites";
import { AppError } from "../src/utils/errors";

// La matriz de permisos, comprobada sobre el middleware real.
//
// ── Por qué esto no basta y aun así hace falta ───────────────────────────────
//
// Aquí se verifica que `requireRole` decide bien; que además esté puesto en las
// rutas correctas se comprueba con la API levantada, en el ensayo. Las dos
// cosas son necesarias: un middleware impecable colgado de la ruta equivocada
// no protege nada, y una ruta bien cableada con un middleware que se equivoca
// tampoco.

const sesion = (rol: string) => ({
  userId: 1,
  email: `${rol.toLowerCase()}@ejemplo.invalid`,
  rol,
  sucursalId: null,
  // Desde FC-B, requireAuth rechaza un token sin organizacion: no puede
  // atenderse una peticion sin saber de quien son los datos.
  organizationId: "org-pruebas",
});

async function correr(
  handler: (req: AuthRequest, res: Response, next: (e?: unknown) => void) => unknown,
  req: Partial<AuthRequest>,
) {
  let error: unknown = null;
  await handler(req as AuthRequest, {} as Response, (e?: unknown) => {
    error = e ?? null;
  });
  return error as AppError | null;
}

/** Los dos guardas que separan mirar de mover. */
const puedeMirar = requireRole("ADMIN", "AGENTE");
const puedeMover = requireRole("ADMIN");

describe("la línea entre mirar y mover", () => {
  it("ADMIN pasa por las dos", async () => {
    expect(await correr(puedeMirar, { user: sesion("ADMIN") })).toBeNull();
    expect(await correr(puedeMover, { user: sesion("ADMIN") })).toBeNull();
  });

  it("AGENTE mira pero no mueve", async () => {
    // Es la decisión entera de este bloque, en dos líneas.
    expect(await correr(puedeMirar, { user: sesion("AGENTE") })).toBeNull();
    const denegado = await correr(puedeMover, { user: sesion("AGENTE") });
    expect(denegado!.statusCode).toBe(403);
  });

  it("VENDEDOR y COMPRAS no llegan a ninguna de las dos", async () => {
    for (const rol of ["VENDEDOR", "COMPRAS"]) {
      expect((await correr(puedeMirar, { user: sesion(rol) }))!.statusCode, rol).toBe(403);
      expect((await correr(puedeMover, { user: sesion(rol) }))!.statusCode, rol).toBe(403);
    }
  });

  it("un rol inventado no abre nada", async () => {
    // El rol del token es texto libre: nadie comprueba que exista en la tabla.
    // Lo que impide el acceso es la lista blanca, no la base de datos.
    const inventado = await correr(puedeMirar, { user: sesion("SUPERADMIN") });
    expect(inventado!.statusCode).toBe(403);
  });

  it("sin sesión responde 401, no 403", async () => {
    // La distinción importa: 401 dice "identifícate", 403 dice "ya sé quién
    // eres y no puedes". Confundirlas le cuenta a un atacante si el rol existe.
    expect((await correr(puedeMirar, {}))!.statusCode).toBe(401);
    expect((await correr(puedeMover, {}))!.statusCode).toBe(401);
  });
});

describe("el token", () => {
  it("sin cabecera responde 401", async () => {
    expect((await correr(requireAuth, { headers: {} }))!.statusCode).toBe(401);
  });

  it("con una firma que no es nuestra responde 401", async () => {
    const error = await correr(requireAuth, {
      headers: { authorization: "Bearer no.es.un.token" },
    });
    expect(error!.statusCode).toBe(401);
  });

  it("un token de AGENTE llega con su rol intacto", async () => {
    const req: Partial<AuthRequest> = {
      headers: { authorization: `Bearer ${signToken(sesion("AGENTE"))}` },
    };
    expect(await correr(requireAuth, req)).toBeNull();
    expect(req.user?.rol).toBe("AGENTE");
  });
});

describe("la política de límites", () => {
  it("el tope por corrida vuelve a ser cincuenta millones", () => {
    expect(LIMITES_OPERATIVOS.maxValorTotalMovido).toBe(50_000_000);
  });

  it("el tope por traslado sigue en diez millones", () => {
    // Es el que de verdad protege: por encima de él nada se mueve sin firma.
    expect(LIMITES_OPERATIVOS.maxValorPorTraslado).toBe(10_000_000);
  });

  it("los topes de cantidad no cambian", () => {
    expect(LIMITES_OPERATIVOS.maxTrasladosPorCorrida).toBe(25);
    expect(LIMITES_OPERATIVOS.maxOrdenesPorCorrida).toBe(10);
  });

  it("sigue congelada", () => {
    expect(Object.isFrozen(LIMITES_OPERATIVOS)).toBe(true);
    expect(() => {
      // @ts-expect-error el tipo ya lo impide; esto comprueba que además falla
      // en ejecución, que es lo que protege de un JavaScript sin tipar.
      LIMITES_OPERATIVOS.maxValorPorTraslado = 999_999_999;
    }).toThrow();
    expect(LIMITES_OPERATIVOS.maxValorPorTraslado).toBe(10_000_000);
  });
});
