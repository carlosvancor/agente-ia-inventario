// @ts-nocheck
// ⛔ LEGACY — Script de prueba manual, NO forma parte del sistema real.
// No está referenciado por ningún npm script. Se conserva solo como ayuda de
// desarrollo. Para correrlo a propósito, exporta ALLOW_LEGACY_TEST=true.
if (process.env.ALLOW_LEGACY_TEST !== "true") {
  console.error(
    "⛔ src/test_venta.ts es LEGACY y no debe ejecutarse en el flujo normal.",
  );
  console.error("   Para correrlo manualmente: ALLOW_LEGACY_TEST=true");
  process.exit(1);
}

// Script para simular una venta automática

async function probarVenta() {
  // Vamos a probar con el primer producto de tu Excel
  const skuPrueba = "PROD-000001";
  const cantidadVenta = 5;

  console.log(`\n🛒 --- INICIANDO SIMULACIÓN DE COMPRA ---`);
  console.log(`📦 Producto a comprar: ${skuPrueba}`);
  console.log(`📉 Cantidad solicitada: ${cantidadVenta}`);
  console.log("⏳ Conectando con el bot...");

  try {
    // Hacemos la petición a tu servidor local (igual que lo haría WhatsApp)
    const response = await fetch("http://localhost:3002/api/vender", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sku: skuPrueba,
        cantidad: cantidadVenta,
      }),
    });

    const data = await response.json();

    console.log("---------------------------------------------------");
    if (response.ok) {
      console.log("✅ ¡ÉXITO! Venta procesada correctamente.");
      console.log("📄 Recibo del Bot:");
      console.log(data);
    } else {
      console.log("❌ ERROR: El bot rechazó la venta.");
      console.log("Motivo:", data);
    }
    console.log("---------------------------------------------------\n");
  } catch (error) {
    console.log("\n❌ ERROR DE CONEXIÓN");
    console.log("¿Está prendido el servidor en la otra terminal?");
    console.log("Asegúrate de correr 'npm run dev' primero.");
  }
}

probarVenta();
