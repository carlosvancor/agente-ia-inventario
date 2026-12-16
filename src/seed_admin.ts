import "dotenv/config";
import bcrypt from "bcrypt";
import { prisma } from "./utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "./tenancy/contexto";

/**
 * Los roles que el sistema reconoce. Debe coincidir con `RolConocido` en
 * `src/middlewares/auth.middleware.ts`; ahí se declara qué puede pedir una
 * ruta, y aquí se garantiza que existan las filas correspondientes.
 *
 * Los roles son GLOBALES: `Rol.nombre` es `@unique` en el esquema y no lleva
 * `organizationId`. No hay un ADMIN por organización, hay un ADMIN y varias
 * organizaciones cuyos usuarios lo referencian.
 */
export const ROLES = ["ADMIN", "COMPRAS", "VENDEDOR", "AGENTE"] as const;

/**
 * La organización de la demo.
 *
 * No la inventa este seed: la crea la migración de tenancy
 * (`20260912170654_add_organization_tenancy`), que inserta
 * `('org-piloto', 'Piloto Demo', true)` de forma idempotente. Aquí solo se
 * localiza, y se crea únicamente si falta.
 */
export const ORG_DEMO = "org-piloto";
const NOMBRE_ORG_DEMO = "Piloto Demo";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * POR QUÉ ESTE SEED NO FUNCIONABA, Y QUÉ CAMBIÓ
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Usaba `new PrismaClient()`: el cliente CRUDO, sin la extensión de tenancy.
 * La extensión es la que rellena `organizationId` en cada `create`, así que sin
 * ella el INSERT salía con el valor por defecto —cadena vacía— y la clave
 * foránea lo rechazaba. El usuario no se creaba nunca.
 *
 * La migración ya lo había advertido, con estas palabras: «El DEFAULT se
 * conserva a proposito: hace que el campo sea opcional en los tipos de Prisma
 * —la extension lo fija siempre en ejecucion— mientras la clave foranea de la
 * FASE 3 impide que el valor vacio sobreviva a un INSERT». Este archivo era el
 * único sitio que no pasaba por la extensión, y por eso era el único que
 * chocaba contra esa clave foránea.
 *
 * El síntoma no era un error llamativo: era un login que rechazaba unas
 * credenciales correctas. `login()` devuelve el mismo 401 para "no existe",
 * "contraseña mala" y "organización inactiva", a propósito y con razón, así que
 * desde fuera no había forma de distinguirlo de un problema de contraseña.
 *
 * ── El patrón, que no es nuevo ────────────────────────────────────────────
 *
 * Es exactamente el de `scripts/seed-multi-tenant.ts`:
 *
 *   · `sinTenantPorqueEsGlobal(...)` para lo que no pertenece a ninguna
 *     organización: el catálogo de roles y el alta de la organización.
 *   · `conTenant(ORG_DEMO, ...)` para el usuario. Dentro de ese contexto
 *     ninguna consulta menciona `organizationId` y aun así ninguna puede
 *     escribir fuera: lo pone la extensión.
 *
 * Es idempotente: correrlo dos veces no duplica roles, ni organizaciones, ni
 * cuentas.
 */
async function main() {
  const email = (process.env.ADMIN_EMAIL || "admin@inventario.com").toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "admin1234";

  // ── 1. Lo global: roles y organización ─────────────────────────────────────
  //
  // `AGENTE` faltaba, y eso costó un hallazgo entero en el Bloque R3: el rol
  // existía en la base de ensayo porque alguien lo insertó a mano, no porque lo
  // creara ningún script. Una base recién migrada o recreada se quedaba sin él,
  // y con ella el Agente Inventario fuera —`requireRole("ADMIN","AGENTE")` le
  // responde 403 aunque todo lo demás esté bien—.
  //
  // Aquí se crean los roles; NO se crea ninguna cuenta con rol AGENTE: una
  // credencial permanente para el agente es una decisión aparte.
  await sinTenantPorqueEsGlobal(
    "el catálogo de roles y el alta de organizaciones son compartidos: no pertenecen a ninguna",
    async () => {
      for (const nombre of ROLES) {
        await prisma.rol.upsert({ where: { nombre }, update: {}, create: { nombre } });
      }

      // La organización: se LOCALIZA, y solo se crea si falta. No se usa un
      // `upsert` con `update` para no reescribir el nombre de una organización
      // que ya exista con otro: esta cuenta no es dueña de ese dato.
      const org = await prisma.organizacion.findUnique({ where: { id: ORG_DEMO } });
      if (!org) {
        await prisma.organizacion.create({
          data: { id: ORG_DEMO, nombre: NOMBRE_ORG_DEMO },
        });
        console.log(`   Organización creada: ${ORG_DEMO}`);
      } else if (!org.activa) {
        // Reactivar SOLO la de la demo, y solo si estaba desactivada. Ninguna
        // otra organización se toca: `login()` rechaza a quien pertenece a una
        // inactiva, así que sin esto la cuenta quedaría creada y sin poder
        // entrar.
        await prisma.organizacion.update({
          where: { id: ORG_DEMO },
          data: { activa: true },
        });
        console.log(`   Organización reactivada: ${ORG_DEMO}`);
      }
    },
  );

  // ── 2. El conflicto, ANTES de escribir nada ────────────────────────────────
  //
  // `Usuario.email` es único GLOBALMENTE, sin organización. Si ese correo ya
  // pertenece a otra organización, este seed se detiene y no lo reasigna:
  // mover una cuenta de inquilino cambia quién ve los datos de quién, y eso no
  // se hace de pasada desde un script de siembra.
  //
  // No es solo cortesía. Dentro de `conTenant`, el `where` del upsert lleva la
  // organización, así que no encontraría esa fila e intentaría CREAR otra con
  // el mismo correo: un choque de unicidad con un mensaje que no explica nada.
  // Mejor detenerse diciendo qué pasa.
  const existente = await sinTenantPorqueEsGlobal(
    "el login busca la cuenta por correo antes de conocer su organización; esta comprobación hace lo mismo",
    () =>
      prisma.usuario.findUnique({
        where: { email },
        select: { id: true, organizationId: true },
      }),
  );

  if (existente && existente.organizationId !== ORG_DEMO) {
    // El correo NO se imprime: lo puso quien ejecuta, ya lo conoce, y la salida
    // de un seed acaba en registros y capturas compartidas.
    throw new Error(
      `El correo indicado ya pertenece a la organización "${existente.organizationId}", ` +
        `no a "${ORG_DEMO}". No se reasigna: mover una cuenta de organización ` +
        `cambia a qué datos accede. Usa otro correo con ADMIN_EMAIL, o decide ` +
        `explícitamente qué hacer con esa cuenta.`,
    );
  }

  // ── 3. El usuario, DENTRO de su organización ───────────────────────────────
  await conTenant(ORG_DEMO, async () => {
    const adminRol = await sinTenantPorqueEsGlobal(
      "leer el catálogo de roles compartido",
      () => prisma.rol.findUniqueOrThrow({ where: { nombre: "ADMIN" } }),
    );

    const passwordHash = await bcrypt.hash(password, 10);

    // `sucursalId` se deja sin asignar a propósito: en este modelo, null
    // significa acceso a TODAS las sedes, que es lo que corresponde a un
    // administrador. Inventarle una sede le quitaría acceso al resto.
    //
    // Tampoco hay campo `activo` en `Usuario`: lo que decide si una cuenta
    // entra es que exista y que su organización esté activa. No se simula una
    // columna que el esquema no tiene.
    await prisma.usuario.upsert({
      where: { email },
      update: { passwordHash, rolId: adminRol.id },
      create: {
        email,
        passwordHash,
        nombre: "Administrador",
        rolId: adminRol.id,
      },
    });
  });

  console.log(`✅ Admin listo: ${email}`);
  console.log(`   Organización: ${ORG_DEMO}`);
  console.log(`   Rol: ADMIN`);
  // La contraseña NO se imprime, ni siquiera la de por defecto. Antes se
  // escribía en claro cuando no venía de `ADMIN_PASSWORD`, con el argumento de
  // que era pública por estar en el código: pero la salida de un seed acaba en
  // registros, capturas y terminales compartidas, y ahí deja de serlo. Si hace
  // falta saberla, está en el código; el aviso de cambiarla se mantiene.
  console.log(
    `   Contraseña: ${
      process.env.ADMIN_PASSWORD
        ? "(desde ADMIN_PASSWORD)"
        : "(valor por defecto del código — cámbiala en cuanto puedas)"
    }`,
  );
  console.log(`   Roles garantizados: ${ROLES.join(", ")}`);
}

// Solo se ejecuta si se invoca como script. Sin esta guarda, importar el módulo
// para leer `ROLES` —lo que hace su prueba— sembraría la base de paso, contra
// la DATABASE_URL que hubiera en el entorno. Un seed que corre por el mero
// hecho de importarlo es un accidente esperando fecha.
if (require.main === module) {
  main()
    .catch((e) => {
      console.error("❌ Error creando admin:", e instanceof Error ? e.message : e);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
