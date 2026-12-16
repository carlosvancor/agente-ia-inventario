import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  console.log('🏎️  Iniciando prueba de velocidad con 100,000 registros...\n')

  // PRUEBA 1: Búsqueda exacta por SKU (Debería ser instantánea)
  // Usamos console.time para medir milisegundos exactos
  console.time('⏱️ Tiempo Búsqueda SKU')
  const productoSku = await prisma.producto.findUnique({
    where: { sku: 'PROD-099000' } // Ajusta 'producto' si tu modelo se llama diferente en el schema
  })
  console.timeEnd('⏱️ Tiempo Búsqueda SKU')

  // PRUEBA 2: Búsqueda de texto en Nombre (Suele ser más lenta sin índices)
  console.time('⏱️ Tiempo Búsqueda Nombre')
  const productoNombre = await prisma.producto.findFirst({
    where: { nombre: 'Producto Genérico 99500' }
  })
  console.timeEnd('⏱️ Tiempo Búsqueda Nombre')

  console.log('\n--- RESULTADOS ---')
  if (productoSku) console.log(`✅ SKU Encontrado: ${productoSku.nombre} - Precio: $${productoSku.precio}`)
  else console.log('❌ SKU No encontrado (verifica el formato del seed)')
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })