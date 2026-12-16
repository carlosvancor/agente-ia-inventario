import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { resolveTestDatabaseUrl } from "./db-url";
import { PUERTO_ESPERADO } from "../scripts/db-guard";

/**
 * El guard del destino de las pruebas.
 *
 * ── Por qué merece suite propia ──────────────────────────────────────────────
 *
 * Las suites VACÍAN tablas. Este guard es lo único que decide contra qué base
 * lo hacen, y hasta FC-A1 comprobaba dos cosas de las cuatro que hacían falta:
 * sufijo y host. Faltaban el puerto y la lista negra, y sin ellos una
 * `DATABASE_URL` apuntando a Plataforma derivaba `plataforma_test` —local y
 * terminado en `_test`— y pasaba los dos cerrojos a la vez.
 *
 * Es el mismo agujero que `scripts/db-guard.ts` ya documentaba para los seeds y
 * había cerrado allí. Aquí seguía abierto pese a que el daño sería el mismo.
 *
 * Las pruebas son puras: se le pasan cadenas y se comprueba qué acepta. No
 * abren una conexión ni necesitan que ninguna base exista.
 */

const ORIGINAL = {
  DATABASE_URL: process.env.DATABASE_URL,
  TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
};

/** Fija el entorno del caso sin arrastrar el de la sesión. */
function conEntorno(vars: { base?: string; explicita?: string }) {
  delete process.env.DATABASE_URL;
  delete process.env.TEST_DATABASE_URL;
  if (vars.base) process.env.DATABASE_URL = vars.base;
  if (vars.explicita) process.env.TEST_DATABASE_URL = vars.explicita;
}

beforeEach(() => conEntorno({}));

afterAll(() => {
  process.env.DATABASE_URL = ORIGINAL.DATABASE_URL;
  process.env.TEST_DATABASE_URL = ORIGINAL.TEST_DATABASE_URL;
});

const local = (base: string, puerto: number = PUERTO_ESPERADO) =>
  `postgresql://u:p@127.0.0.1:${puerto}/${base}`;

describe("acepta solo el destino del piloto", () => {
  it("deriva el sufijo _test de DATABASE_URL", () => {
    conEntorno({ base: local("bot_inventario") });
    expect(resolveTestDatabaseUrl()).toContain("bot_inventario_test");
  });

  it("acepta una TEST_DATABASE_URL explícita bien formada", () => {
    conEntorno({ explicita: local("lo_que_sea_test") });
    expect(resolveTestDatabaseUrl()).toContain("lo_que_sea_test");
  });

  it("sin ninguna de las dos, aborta", () => {
    expect(() => resolveTestDatabaseUrl()).toThrow(/Falta DATABASE_URL/);
  });
});

describe("el nombre debe terminar en _test", () => {
  it("rechaza una base sin el sufijo", () => {
    conEntorno({ explicita: local("bot_inventario") });
    expect(() => resolveTestDatabaseUrl()).toThrow(/\*_test/);
  });
});

describe("el servidor debe ser local", () => {
  for (const host of ["db.supabase.co", "algo.neon.tech", "10.0.0.5"]) {
    it(`rechaza el host "${host}"`, () => {
      conEntorno({
        explicita: `postgresql://u:p@${host}:${PUERTO_ESPERADO}/x_test`,
      });
      expect(() => resolveTestDatabaseUrl()).toThrow();
    });
  }
});

describe("el puerto debe ser el del piloto", () => {
  it("rechaza el 5432, que es el de Plataforma", () => {
    conEntorno({ explicita: local("bot_inventario_test", 5432) });
    expect(() => resolveTestDatabaseUrl()).toThrow(/5432 es el de Plataforma/);
  });

  it("rechaza una URL sin puerto: Postgres asumiría el 5432", () => {
    conEntorno({ explicita: "postgresql://u:p@127.0.0.1/bot_inventario_test" });
    expect(() => resolveTestDatabaseUrl()).toThrow(/puerto/);
  });

  it("acepta el puerto del piloto", () => {
    conEntorno({ explicita: local("bot_inventario_test") });
    expect(() => resolveTestDatabaseUrl()).not.toThrow();
  });
});

describe("las bases protegidas no se alcanzan ni con el sufijo", () => {
  // Es el caso que motivó la corrección: los dos cerrojos antiguos —sufijo y
  // host— lo dejaban pasar entero.
  it("rechaza plataforma_test", () => {
    conEntorno({ explicita: local("plataforma_test") });
    expect(() => resolveTestDatabaseUrl()).toThrow(/base protegida/);
  });

  it("rechaza postgres_test", () => {
    conEntorno({ explicita: local("postgres_test") });
    expect(() => resolveTestDatabaseUrl()).toThrow(/base protegida/);
  });

  it("rechaza derivar desde DATABASE_URL apuntando a plataforma", () => {
    conEntorno({ base: local("plataforma") });
    expect(() => resolveTestDatabaseUrl()).toThrow(/base protegida/);
  });

  it("bot_inventario_test sigue siendo válida", () => {
    conEntorno({ explicita: local("bot_inventario_test") });
    expect(() => resolveTestDatabaseUrl()).not.toThrow();
  });
});
