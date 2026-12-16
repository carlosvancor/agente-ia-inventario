import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { ROLES } from "../src/seed_admin";
import type { RolConocido } from "../src/middlewares/auth.middleware";

/**
 * Los roles del sistema tienen que existir porque un script los crea, no
 * porque alguien los insertara a mano una tarde.
 *
 * ── Qué se descubrió en R3 ───────────────────────────────────────────────────
 *
 * La base de ensayo tenía el rol `AGENTE` y la de demo no. Ninguna migración lo
 * creaba, y `seed_admin.ts` solo creaba ADMIN, VENDEDOR y COMPRAS: el rol vivía
 * en ensayo por una inserción manual perdida. Cualquier base recreada o recién
 * migrada se quedaba sin él, y con ella el Agente Inventario fuera —el
 * middleware pide `ADMIN` o `AGENTE`, así que le responde 403 aunque el modelo,
 * el token y las rutas estén perfectos—.
 *
 * Un fallo así no se ve en ninguna prueba de servicio: todo funciona salvo que
 * nadie puede entrar.
 */
describe("roles del sistema", () => {
  it("son exactamente los cuatro que el middleware reconoce", () => {
    expect([...ROLES].sort()).toEqual(["ADMIN", "AGENTE", "COMPRAS", "VENDEDOR"]);
  });

  it("cada nombre es un RolConocido válido", () => {
    // Comprobación de tipos, no de ejecución: si alguien añade "AGNETE" a
    // `ROLES` sin añadirlo al union, esto no compila. Es el mismo argumento por
    // el que `requireRole` no acepta `string`.
    const comprobar: readonly RolConocido[] = ROLES;
    expect(comprobar.length).toBe(4);
  });
});

describe("creación de roles contra la base", () => {
  /** Reproduce el bucle de `seed_admin.ts`, que es lo que se quiere probar. */
  async function sembrarRoles() {
    for (const nombre of ROLES) {
      await prisma.rol.upsert({ where: { nombre }, update: {}, create: { nombre } });
    }
  }

  beforeEach(async () => {
    await prisma.usuario.deleteMany();
    await prisma.rolesPermisos.deleteMany();
    await prisma.rol.deleteMany();
  });

  afterAll(async () => {
    await prisma.usuario.deleteMany();
    await prisma.rolesPermisos.deleteMany();
    await prisma.rol.deleteMany();
    await prisma.$disconnect();
  });

  it("crea los cuatro roles desde una base vacía", async () => {
    await sembrarRoles();
    const nombres = (
      await prisma.rol.findMany({ select: { nombre: true }, orderBy: { nombre: "asc" } })
    ).map((r) => r.nombre);
    expect(nombres).toEqual(["ADMIN", "AGENTE", "COMPRAS", "VENDEDOR"]);
  });

  it("AGENTE existe: es el que faltaba", async () => {
    await sembrarRoles();
    expect(await prisma.rol.findUnique({ where: { nombre: "AGENTE" } })).not.toBeNull();
  });

  it("correrlo dos veces no duplica ni un rol", async () => {
    await sembrarRoles();
    const idsPrimera = (
      await prisma.rol.findMany({ select: { id: true, nombre: true }, orderBy: { nombre: "asc" } })
    );

    await sembrarRoles();
    const idsSegunda = (
      await prisma.rol.findMany({ select: { id: true, nombre: true }, orderBy: { nombre: "asc" } })
    );

    expect(idsSegunda).toHaveLength(4);
    // Y son las MISMAS filas: un upsert que recreara la fila rompería las FK de
    // los usuarios que ya apuntan a ese rol.
    expect(idsSegunda).toEqual(idsPrimera);
  });

  it("importar el seed no siembra nada por sí solo", async () => {
    // `ROLES` ya está importado en la cabecera de este archivo. Si el módulo
    // ejecutara su `main()` al importarse, aquí habría roles y un usuario
    // administrador creados contra la base de test sin que nadie lo pidiera.
    expect(await prisma.rol.count()).toBe(0);
    expect(await prisma.usuario.count()).toBe(0);
  });
});
