import "dotenv/config";
import bcrypt from "bcrypt";
import { prisma } from "../src/utils/prisma";
import {
  conTenant,
  sinTenantPorqueEsGlobal,
} from "../src/tenancy/contexto";
import { assertLocalDb } from "./db-guard";

/**
 * Siembra dos organizaciones con datos separados.
 *
 * ── Para qué sirve, y por qué no vale el seed de siempre ─────────────────────
 *
 * El seed comercial llena una organización. Eso demuestra que el sistema
 * funciona, no que aísla. Para lo segundo hacen falta dos inquilinos cuyos
 * datos se PAREZCAN: mismo SKU, mismo código de sede, nombres de cliente
 * parecidos. Un aislamiento que solo se sostiene cuando los datos son distintos
 * no es un aislamiento, es una coincidencia.
 *
 * De ahí que el catálogo sea deliberadamente idéntico en las dos. Si las claves
 * únicas no fueran compuestas por organización, este seed fallaría al insertar
 * el primer producto de la segunda — que es exactamente la comprobación que
 * interesa.
 *
 * ── Lo que este script NO hace ───────────────────────────────────────────────
 *
 * No borra nada de nadie. Es idempotente por `upsert` sobre claves que ya
 * incluyen la organización, así que correrlo dos veces deja el mismo estado y
 * no toca `org-piloto` ni ninguna otra organización que exista.
 *
 * Tampoco genera volumen: son decenas de filas, no miles. El seed sintético
 * sigue siendo el sitio para medir rendimiento.
 *
 * ── El guardián ──────────────────────────────────────────────────────────────
 *
 * Se reutiliza `assertLocalDb`, el mismo de los seeds existentes: host local,
 * puerto del piloto, base de la lista permitida y bandera explícita para
 * escribir sobre la demo. No se relaja para este script.
 */

// ── Datos ────────────────────────────────────────────────────────────────────

const ORGS = [
  { id: "org-alpha", nombre: "Alpha Distribuciones S.A." },
  { id: "org-beta", nombre: "Beta Comercial Ltda." },
] as const;

/** Los roles son catálogo COMPARTIDO: no llevan organización. */
const ROLES = ["ADMIN", "AGENTE", "COMPRAS", "VENDEDOR"];

/**
 * Sedes, con el MISMO código en las dos organizaciones.
 *
 * Es el caso que rompía antes: `Sucursal.codigo` era único global, así que
 * "BOG-01" solo podía existir una vez en toda la base.
 */
const SEDES = [
  { codigo: "BOG-01", nombre: "Bogotá Centro", ciudad: "Bogotá", departamento: "Cundinamarca" },
  { codigo: "MED-01", nombre: "Medellín Norte", ciudad: "Medellín", departamento: "Antioquia" },
  { codigo: "CAL-01", nombre: "Cali Sur", ciudad: "Cali", departamento: "Valle del Cauca" },
];

/** Catálogo idéntico en ambas: mismos SKU, precios distintos por organización. */
const PRODUCTOS = Array.from({ length: 20 }, (_, i) => ({
  sku: `SKU-${String(i + 1).padStart(4, "0")}`,
  nombre: `Producto ${i + 1}`,
}));

/**
 * Contraseña de las cuentas de prueba.
 *
 * No es un secreto y no puede serlo: está en un archivo versionado. Las cuentas
 * que crea este script solo existen en bases de ensayo y prueba —el guardián no
 * deja escribir en otra sin bandera explícita—, y sus correos usan el TLD
 * `.invalid`, reservado por la RFC 2606 y no registrable.
 */
const CLAVE_DEMO = "inventario-demo-no-produccion";

// ── Siembra ──────────────────────────────────────────────────────────────────

async function catalogoCompartido() {
  // Roles y permisos no pertenecen a ningún inquilino, así que se crean fuera
  // de todo contexto. Es el mismo motivo por el que el login lo hace.
  await sinTenantPorqueEsGlobal(
    "el catálogo de roles es compartido: no pertenece a ninguna organización",
    async () => {
      for (const nombre of ROLES) {
        await prisma.rol.upsert({ where: { nombre }, update: {}, create: { nombre } });
      }
      for (const { id, nombre } of ORGS) {
        await prisma.organizacion.upsert({
          where: { id },
          update: { nombre },
          create: { id, nombre },
        });
      }
    },
  );
}

async function sembrarOrganizacion(orgId: string, indice: number) {
  // Todo lo que sigue corre DENTRO de la organización: ni una sola consulta
  // menciona `organizationId`, y aun así ninguna puede escribir fuera. Es la
  // demostración práctica de para qué sirve la extensión.
  await conTenant(orgId, async () => {
    const rolesPorNombre = await sinTenantPorqueEsGlobal(
      "leer el catálogo de roles compartido",
      () => prisma.rol.findMany({ select: { id: true, nombre: true } }),
    );
    const idDeRol = (n: string) => rolesPorNombre.find((r) => r.nombre === n)!.id;

    // ── Sedes ────────────────────────────────────────────────────────────────
    const sedes = [];
    for (const s of SEDES) {
      sedes.push(
        await prisma.sucursal.upsert({
          where: { organizationId_codigo: { organizationId: orgId, codigo: s.codigo } },
          update: { nombre: s.nombre, ciudad: s.ciudad, departamento: s.departamento },
          create: { ...s, ubicacion: `${s.ciudad}, ${s.departamento}` },
        }),
      );
    }

    // ── Personas ─────────────────────────────────────────────────────────────
    const hash = await bcrypt.hash(CLAVE_DEMO, 10);
    const sufijo = orgId.replace("org-", "");
    for (const [rol, sede] of [
      ["ADMIN", null],
      ["AGENTE", null],
      ["VENDEDOR", sedes[0].id],
    ] as const) {
      const email = `${rol.toLowerCase()}.${sufijo}@ejemplo.invalid`;
      await prisma.usuario.upsert({
        where: { email },
        update: { rolId: idDeRol(rol), sucursalId: sede },
        create: {
          email,
          nombre: `${rol} de ${sufijo}`,
          passwordHash: hash,
          rolId: idDeRol(rol),
          sucursalId: sede,
        },
      });
    }

    // ── Catálogo ─────────────────────────────────────────────────────────────
    //
    // Los precios difieren entre organizaciones a propósito: si una consulta se
    // cruzara de inquilino, la cifra cantaría en vez de pasar por buena.
    const productos = [];
    for (const p of PRODUCTOS) {
      const costo = 1000 * (indice + 1) + productos.length * 10;
      productos.push(
        await prisma.producto.upsert({
          where: { organizationId_sku: { organizationId: orgId, sku: p.sku } },
          update: { nombre: p.nombre, costo, precio: costo * 1.25 },
          create: { sku: p.sku, nombre: p.nombre, costo, precio: costo * 1.25 },
        }),
      );
    }

    // ── Existencias ──────────────────────────────────────────────────────────
    for (const sede of sedes) {
      for (const producto of productos) {
        await prisma.inventario.upsert({
          where: { sucursalId_productoId: { sucursalId: sede.id, productoId: producto.id } },
          update: {},
          create: {
            sucursalId: sede.id,
            productoId: producto.id,
            cantidad: 10 + ((producto.id + sede.id) % 40),
          },
        });
      }
    }

    // ── Clientes ─────────────────────────────────────────────────────────────
    const clientes = [];
    for (let i = 1; i <= 4; i++) {
      const nombre = `Cliente ${i} de ${sufijo}`;
      const ya = await prisma.cliente.findFirst({ where: { nombre } });
      clientes.push(
        ya ??
          (await prisma.cliente.create({
            data: { nombre, tipo: "MINORISTA", sucursalPreferidaId: sedes[i % sedes.length].id },
          })),
      );
    }

    // ── Ventas ───────────────────────────────────────────────────────────────
    //
    // Solo si no hay ninguna: las ventas no tienen clave natural, así que
    // sembrarlas dos veces las duplicaría en vez de dejar el mismo estado.
    if ((await prisma.venta.count()) === 0) {
      for (let i = 0; i < 12; i++) {
        const producto = productos[i % productos.length];
        const sede = sedes[i % sedes.length];
        const cantidad = 1 + (i % 3);
        await prisma.venta.create({
          data: {
            productoId: producto.id,
            sucursalId: sede.id,
            clienteId: clientes[i % clientes.length].id,
            sku: producto.sku,
            nombre: producto.nombre,
            cantidad,
            precioUnitario: producto.precio,
            total: producto.precio * cantidad,
            costoUnitario: producto.costo,
          },
        });
      }
    }

    return {
      sedes: sedes.length,
      productos: productos.length,
      clientes: clientes.length,
      ventas: await prisma.venta.count(),
      inventario: await prisma.inventario.count(),
    };
  });
}

export async function sembrarMultiTenant() {
  await catalogoCompartido();
  const resumen: Record<string, unknown> = {};
  for (let i = 0; i < ORGS.length; i++) {
    resumen[ORGS[i].id] = await sembrarOrganizacion(ORGS[i].id, i);
  }
  return resumen;
}

// ── Entrada por línea de comandos ────────────────────────────────────────────

if (require.main === module) {
  // El guardián va ANTES de abrir una sola conexión. Nombra el host, el puerto
  // o la base si rechaza, y nunca la credencial.
  const base = assertLocalDb(process.env.DATABASE_URL, process.argv);
  console.log(`Sembrando dos organizaciones en "${base}"…`);

  sembrarMultiTenant()
    .then((r) => {
      console.log(JSON.stringify(r, null, 2));
      console.log(
        "\nCuentas creadas: {admin,agente,vendedor}.{alpha,beta}@ejemplo.invalid",
      );
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
