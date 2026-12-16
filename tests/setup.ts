import { beforeAll, beforeEach } from "vitest";
import { resolveTestDatabaseUrl } from "./db-url";

// Se ejecuta ANTES que cualquier archivo de test. Es imprescindible que sea así:
// `src/utils/prisma.ts` construye el PrismaClient en el momento de importarse, y
// Prisma lee DATABASE_URL en ese instante. Redirigirla después no tendría efecto.
process.env.DATABASE_URL = resolveTestDatabaseUrl();
process.env.NODE_ENV = "test";

/**
 * Las organizaciones con las que corren las pruebas.
 *
 * ── Por qué tres y no una ────────────────────────────────────────────────────
 *
 * `ORG_PRUEBAS` es donde vive todo lo que las suites de siempre crean y borran:
 * son pruebas de negocio, no de tenancy, y les da igual en qué organización
 * están mientras estén en una.
 *
 * `ORG_A` y `ORG_B` existen para lo contrario: las suites de aislamiento
 * necesitan dos inquilinos distintos y con datos que se parezcan —mismo SKU,
 * mismo código de sede— porque un aislamiento que solo funciona cuando los
 * datos son distintos no es un aislamiento.
 */
export const ORG_PRUEBAS = "org-pruebas";
export const ORG_A = "org-alpha";
export const ORG_B = "org-beta";

// ── El contexto se fija al cargar el módulo, no solo en los hooks ────────────
//
// `beforeEach` llega tarde para las suites que preparan sus datos en un
// `beforeAll`: ese hook corre ANTES, y sus consultas se encontraban sin
// organización. Fijarlo aquí, en la carga del archivo de setup, hace que todo
// lo que venga después —hooks propios de cada suite incluidos— nazca dentro.
const { entrarEnTenant: entrar, fijarTenantPorDefecto } = await import(
  "../src/tenancy/contexto"
);
entrar(ORG_PRUEBAS);

// Y el respaldo, para los hooks `beforeAll`/`afterAll` de cada suite: corren en
// contextos asíncronos hermanos y `enterWith` no los alcanza. Ver la nota larga
// en `contexto.ts` sobre por qué esto no debilita la garantía en producción.
fijarTenantPorDefecto(ORG_PRUEBAS);

beforeAll(async () => {
  // Los imports van dentro y no arriba: `prisma` lee DATABASE_URL al cargarse,
  // y arriba se cargaría antes de que la línea de más arriba la haya fijado.
  const { prisma } = await import("../src/utils/prisma");
  const { sinTenantPorqueEsGlobal } = await import("../src/tenancy/contexto");

  // Las organizaciones tienen que existir antes que cualquier fila que las
  // referencie: la clave foránea no es negociable. Se crean fuera de todo
  // inquilino porque una organización no pertenece a ninguna.
  await sinTenantPorqueEsGlobal(
    "crear las organizaciones de prueba, que no pertenecen a ninguna",
    async () => {
      for (const [id, nombre] of [
        [ORG_PRUEBAS, "Organización de pruebas"],
        [ORG_A, "Alpha S.A."],
        [ORG_B, "Beta Ltda."],
      ]) {
        await prisma.organizacion.upsert({
          where: { id },
          update: {},
          create: { id, nombre },
        });
      }
    },
  );
});

beforeEach(async () => {
  const { entrarEnTenant } = await import("../src/tenancy/contexto");
  // Cada caso arranca dentro de una organización.
  //
  // ── Por qué esto no tapa el fallo que la tenancy debe detectar ─────────────
  //
  // Podría parecer que dar contexto a todo el mundo anula la garantía de
  // "sin organización no hay consulta". No la anula: esa garantía se comprueba
  // en `tenancy-fail-closed.test.ts`, que sale del contexto a propósito y
  // verifica que las consultas se niegan a ejecutarse.
  //
  // Lo que esto evita es otra cosa: que 573 pruebas de negocio fallen por un
  // motivo que no tiene nada que ver con lo que cada una comprueba, y que el
  // ruido acabe escondiendo un fallo real.
  entrarEnTenant(ORG_PRUEBAS);
});
