# Agente IA de Inventario

API REST de inventario multi-sucursal con agente de IA, auditoría y dashboard.
Express + Prisma + PostgreSQL. Los datos de la demo son 100 % sintéticos.

---

## 📦 Requisitos

- Node.js 20 o superior
- Docker (para PostgreSQL)
- Un motor de IA compatible con el formato de mensajes de OpenAI, configurado con
  `AI_BASE_URL` y `AI_MODEL`. **[COMPLETAR: programa y modelo usados]**

---

## ⚙️ Arranque rápido

```bash
# 1. Dependencias
npm install

# 2. Variables de entorno (defínelas ANTES del primer arranque de la BD)
cp .env.example .env
# Edita en .env: POSTGRES_PASSWORD, DATABASE_URL (misma contraseña),
# JWT_SECRET y ADMIN_PASSWORD

# 3. Base de datos (PostgreSQL en el puerto 5433)
docker compose up -d
npm run db:migrate

# 4. Datos de demo, en este orden, y usuario administrador
npm run db:seed:sintetico
npm run db:seed:comercial
npm run db:seed:admin

# 5. API en http://127.0.0.1:3002 (hot-reload)
npm run dev
```

Con `AUTH_ENFORCED` vacío, la autenticación global está desactivada en
desarrollo y activada en producción.

---

## 🤖 Dashboard y agente

El dashboard está en `dashboard/` y apunta a la API con `VITE_API_BASE_URL`
(por defecto `http://127.0.0.1:3002`). Desde su ventana de IA se hacen consultas
al agente sobre el inventario de la base de datos.

**[COMPLETAR: comando para arrancar el dashboard y dos preguntas de ejemplo]**

---

## 🌱 Escenarios de datos

El proyecto usa datos 100 % sintéticos. `db:seed:sintetico` limpia productos, sucursales, inventario, ventas y compras antes de reconstruir.

### Escenario de demo

Demo rica, con volumen realista y datos comerciales relacionados.

```bash
npm run db:seed:sintetico   # 1º — obligatorio primero
npm run db:seed:comercial   # 2º — aditivo, asume que el anterior ya corrió
```

| | |
|---|---|
| Productos | 15.000 |
| Sucursales | 15 (`SUC-001`…`SUC-015`) |
| Filas de inventario | 225.000 (producto × sucursal) |
| Ventas | 3.800 — 800 de ellas asociadas a cliente |
| Clientes | 200 |
| Proveedores | 38 |
| Órdenes de compra | 80 |

Incluye distribución de stock pensada para probar alertas: ~6 % agotado, ~12 % bajo
(1–5 unidades). Ambos scripts abortan si `DATABASE_URL` no apunta a una base local.

> **Las ventas y órdenes son una foto estática: no mueven inventario.** Se insertan
> directamente en la BD sin pasar por `processVenta` ni `recibirOrdenCompra`, así que
> las 80 órdenes quedan en `PENDIENTE` y el stock nunca se descuenta ni se incrementa.
> La simulación funcional está pendiente — ver [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md).

---

## 🌐 Endpoints

### Health check
```
GET /health
```

### Buscar productos
```
GET /api/buscar?buscar=aceite&sucursal=1&pagina=1&limite=5
```

| Query      | Descripción                       | Default |
|------------|-----------------------------------|---------|
| `buscar`   | Texto a buscar en el nombre       |         |
| `sucursal` | ID de sucursal (filtra con stock) | todas   |
| `pagina`   | Página de resultados              | 1       |
| `limite`   | Resultados por página (máx. 50)   | 5       |

### Consultar stock por SKU
```
GET /api/stock/:sku
```

### Registrar venta
```
POST /api/vender
Content-Type: application/json

{
  "sku": "PROD-001",
  "cantidad": 5,
  "sucursalId": 1     // opcional — si se omite, usa la primera con stock
}
```

### Ajustar stock manualmente
```
PATCH /api/stock/ajustar
Content-Type: application/json

{
  "sku": "PROD-001",
  "sucursalId": 2,
  "cantidad": 100
}
```

---

## 🧪 Pruebas

```bash
npx tsc --noEmit    # comprobación de tipos
npx vitest run      # suite de pruebas
```

`tests/e2e/asistente-agente.e2e.ts` se ejecuta a mano y necesita el repositorio
privado de Plataforma; no forma parte de la suite normal.

---

## 📋 Scripts útiles

| Comando | Acción |
|---------|--------|
| `npm run dev` | Servidor con hot-reload |
| `npm run build` | Compilar TypeScript |
| `npm run db:studio` | Abrir Prisma Studio (GUI de BD) |
| `npm run db:seed:sintetico` | **Escenario extendido (1/2):** 15.000 productos, 15 sucursales colombianas |
| `npm run db:seed:comercial` | **Escenario extendido (2/2):** clientes, proveedores, ventas y órdenes |
| `npm run db:seed:admin` | Crear usuario administrador |
| `npm run db:reset` | Borrar todo y migrar desde cero |

---

## 🗂️ Estructura del proyecto

```
src/
├── agent/          # Agente de IA: orquestador, configuración y cliente de la API
├── controllers/    # Lógica de negocio
├── data/           # Acceso a datos de inventario
├── middlewares/    # Manejo central de errores
├── routes/         # Definición de rutas
├── services/       # Servicios (auditoría, reposición, traslados)
├── utils/          # Utilidades (Prisma, configuración)
└── index.ts        # Entrada del servidor
dashboard/          # Dashboard (Vite)
scripts/            # Seeds y utilidades
prisma/             # schema.prisma y migraciones
docs/               # Documentación técnica
tests/              # Pruebas
```

---

## 📄 Licencia

[MIT](LICENSE) © 2026 Carlos Vancor
