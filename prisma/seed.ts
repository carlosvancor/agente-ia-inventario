// ⛔ LEGACY — NO USAR EN EL FLUJO REAL.
// Genera 100.000 productos ficticios SIN stock ni costo y contradice el flujo
// oficial de datos (scripts/cargar_data.ts, ver README).
// Se conserva solo como referencia histórica. Para ejecutarlo a propósito,
// exporta ALLOW_LEGACY_SEED=true de forma explícita.
if (process.env.ALLOW_LEGACY_SEED !== "true") {
  console.error(
    "⛔ prisma/seed.ts está marcado como LEGACY y no debe ejecutarse.",
  );
  console.error(
    "   Flujo real de datos: npm run db:seed:sintetico",
  );
  console.error(
    "   Si de verdad quieres correr este seed ficticio: ALLOW_LEGACY_SEED=true",
  );
  process.exit(1);
}

import { PrismaClient } from "@prisma/client";

// Al no pasarle nada, busca automáticamente en el schema.prisma y el .env
const prisma = new PrismaClient();

async function main() {
  console.log("🌱 Iniciando la siembra de datos...");

  // --- Crear Roles ---
  const rolAdmin = await prisma.rol.upsert({
    where: { nombre: "ADMIN" },
    update: {},
    create: { nombre: "ADMIN" },
  });

  await prisma.rol.upsert({
    where: { nombre: "VENDEDOR" },
    update: {},
    create: { nombre: "VENDEDOR" },
  });

  // --- Crear Usuario Admin ---
  await prisma.usuario.upsert({
    where: { email: "admin@inventario.com" },
    update: {},
    create: {
      email: "admin@inventario.com",
      passwordHash: "secreto123",
      nombre: "Carlos Admin",
      rolId: rolAdmin.id,
    },
  });
  console.log("👤 Usuario Admin creado: admin@inventario.com");

  // --- Crear 100 Sucursales ---
  console.log("🏢 Generando 100 sucursales...");
  const sucursalesData = [];
  for (let i = 1; i <= 100; i++) {
    sucursalesData.push({
      codigo: `SUC-${i.toString().padStart(3, "0")}`,
      nombre: `Sucursal ${i} - Panamá`,
      ubicacion: `Ubicación ${i}`,
    });
  }
  await prisma.sucursal.createMany({
    data: sucursalesData,
    skipDuplicates: true,
  });

  // --- Crear 100,000 Productos ---
  console.log("📦 Generando 100,000 productos... (Esto tomará unos segundos)");
  const totalProductos = 100000;
  const lote = 2000;

  for (let i = 0; i < totalProductos; i += lote) {
    const productos = [];
    for (let j = 0; j < lote; j++) {
      const id = i + j + 1;
      productos.push({
        sku: `PROD-${id.toString().padStart(6, "0")}`,
        nombre: `Producto Genérico ${id}`,
        precio: Math.floor(Math.random() * 500) + 10,
        descripcion: `Descripción técnica del producto de prueba número ${id}`,
      });
    }
    await prisma.producto.createMany({ data: productos, skipDuplicates: true });
    process.stdout.write(".");
  }

  console.log("\n✅ ¡Carga masiva completada exitosamente!");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
