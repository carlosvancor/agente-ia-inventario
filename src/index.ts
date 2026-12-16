import "dotenv/config";
import path from "path";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import inventoryRoutes from "./routes/inventory.routes";
import clientesRoutes from "./routes/clientes.routes";
import authRoutes from "./routes/auth.routes";
import usuariosRoutes from "./routes/usuarios.routes";
import proveedoresRoutes from "./routes/proveedores.routes";
import comprasRoutes from "./routes/compras.routes";
import reportesRoutes from "./routes/reportes.routes";
import agenteRoutes from "./routes/agente.routes";
import trasladosRoutes from "./routes/traslados.routes";
import operacionesRoutes from "./routes/operaciones.routes";
import auditoriaRoutes from "./routes/auditoria.routes";
import tableroRoutes from "./routes/tablero.routes";
import internalRoutes from "./routes/internal.routes";
import { createInventoryRouter } from "./api/inventory.routes";
import { InventoryRepositoryImpl } from "./data/inventory.repository";
import { createMotorReglasDataSource } from "./data/inventory.datasource";
import { globalLimiter } from "./middlewares/rate-limit.middleware";
import { errorHandler } from "./middlewares/error.middleware";
import { prisma } from "./utils/prisma";
import { publicClientConfig, bannerCliente } from "./utils/config";

const app = express();
// Number(): `app.listen(port, host, cb)` exige un número. Con la forma de un
// solo argumento el string colaba, pero al fijar el host dejó de compilar.
const PORT = Number(process.env.PORT) || 3002;

// ── Middlewares ────────────────────────────────────────────────────────────────
const isProd = process.env.NODE_ENV === "production";
const corsOrigin = process.env.CORS_ORIGIN;

if (isProd && !corsOrigin) {
  console.warn(
    "⚠️  CORS_ORIGIN no está definido en producción. Se rechazarán las peticiones cross-origin " +
      "hasta configurarlo (el dashboard servido por este mismo servidor seguirá funcionando).",
  );
}

const corsOptions: cors.CorsOptions = isProd
  ? { origin: corsOrigin || false }
  : { origin: [/localhost(:\d+)?$/, /127\.0\.0\.1(:\d+)?$/] };

// Helmet: cabeceras de seguridad. contentSecurityPolicy desactivado porque el
// dashboard usa estilos/scripts inline y una CSP estricta los bloquearía.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors(corsOptions));
app.use(express.json({ limit: "1mb" })); // límite de body para evitar DoS por payload
app.use("/api", globalLimiter); // rate-limit base por IP en toda la API

// ── Rutas ──────────────────────────────────────────────────────────────────────
// Config pública del cliente para el dashboard (solo campos seguros; nunca secretos).
app.get("/api/config", (_req, res) => {
  res.json(publicClientConfig);
});

app.use("/api/auth", authRoutes);
app.use("/api/usuarios", usuariosRoutes);
app.use("/api/clientes", clientesRoutes);
app.use("/api/proveedores", proveedoresRoutes);
app.use("/api/compras", comprasRoutes);
app.use("/api/reportes", reportesRoutes);
app.use("/api/agente", agenteRoutes);
// Antes del router general de inventario: este monta rutas sin prefijo propio
// y una ruta suya podria capturar /api/traslados/... antes de llegar aqui.
app.use("/api/traslados", trasladosRoutes);
app.use("/api/operaciones", operacionesRoutes);
app.use("/api/auditoria", auditoriaRoutes);
// Alertas y recomendaciones cuelgan de /api directamente; van antes del router
// general de inventario por la misma razon que los anteriores.
app.use("/api", tableroRoutes);
app.use("/api", inventoryRoutes);

// ── Inventario v1 (datos resueltos por MotorReglas) ───────────────────────────────
// Coexiste con las rutas legacy de arriba: aquéllas leen el modelo Prisma propio
// de Repo A; éstas consumen las reglas ya resueltas por MotorReglas y no las
// recalculan. Son dos universos de datos distintos, por eso van en prefijos
// separados.
//
// El data source se construye aquí, no dentro del router: cambiarlo por uno SQL
// —o por un doble en tests— no exige tocar controladores ni rutas.
const inventoryRepository = new InventoryRepositoryImpl(
  createMotorReglasDataSource(),
);
app.use("/api/v1/inventory", createInventoryRouter(inventoryRepository));

// ── Puerta interna para Plataforma/AsistenteIA (FC-C2) ──────────────────────────────
//
// Fuera de /api/ a proposito: no la llama un navegador. Exige la credencial de
// servicio INVENTARIO_SERVICE_SECRET y falla cerrada si no esta
// configurada -- sin ella responde 401 a todo el mundo, que es lo correcto.
//
// Solo lectura y simulacion. Las nueve operaciones estan en una lista cerrada en
// internal.controller.ts; vender, ajustar stock, ejecutar y aprobar no figuran y
// por tanto no existen para esta puerta.
app.use("/internal", internalRoutes);

const dashboardPath = path.join(process.cwd(), "dashboard_inventario.html");

app.get(["/", "/dashboard"], (_req, res) => {
  res.sendFile(dashboardPath);
});

// Ruta de salud: verifica que el servidor está vivo Y que la BD responde
app.get("/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", db: "up", timestamp: new Date().toISOString() });
  } catch (err) {
    console.error("❌ Health check: la base de datos no responde:", err);
    res.status(503).json({
      status: "unhealthy",
      db: "down",
      timestamp: new Date().toISOString(),
    });
  }
});

// ── Manejo central de errores (debe ir al FINAL) ───────────────────────────────
app.use(errorHandler);

// ── Inicio del servidor ────────────────────────────────────────────────────────
const start = async () => {
  // Falla rápido si la BD no está disponible: mejor no arrancar que aceptar
  // peticiones que van a fallar todas con 500.
  try {
    await prisma.$connect();
    console.log("✅ Conexión a la base de datos establecida.");
    console.log(bannerCliente());
  } catch (err) {
    console.error(
      "❌ No se pudo conectar a la base de datos. Revisa DATABASE_URL en el entorno.",
    );
    console.error(err);
    process.exit(1);
  }

  // Ligado a loopback a propósito: sin el host explícito, Express escucha en `::`
  // (todas las interfaces) y la API queda visible desde el resto de la LAN. Para
  // exponerla —detrás de un proxy inverso, por ejemplo— hay que cambiar esto
  // conscientemente, no heredarlo por defecto.
  const server = app.listen(PORT, "127.0.0.1", () => {
    console.log(`\n🚀 Servidor listo en http://127.0.0.1:${PORT}`);
    console.log(`🏥 Health check: http://localhost:${PORT}/health`);
    console.log(
      `📦 Buscar:       http://localhost:${PORT}/api/buscar?buscar=aceite`,
    );
  });

  // ── Apagado limpio (evita conexiones colgadas a la BD) ────────────────────────
  const shutdown = async (signal: string) => {
    console.log(`\n⚠️  ${signal} recibido. Cerrando servidor...`);
    server.close(async () => {
      await prisma.$disconnect();
      console.log("✅ Servidor apagado correctamente.");
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

start();
