# Agente IA de Inventario — API REST

API de inventario multi-sucursal con Express + Prisma + PostgreSQL.

Incluye un dashboard operativo servido por la propia API y un orquestador de IA
opcional. Los datos de demo son 100 % sintéticos: 15.000 productos en 15 sedes.

---

## ⚙️ Setup

```bash
# 1. Instalar dependencias
npm install

# 2. Configurar variables de entorno
cp .env.example .env
# Editar DATABASE_URL en .env

# 3. Crear tablas en la BD
npm run db:migrate

# 4. Sembrar datos → ver "Escenarios de datos" abajo

# 5. Iniciar en desarrollo (hot-reload)
npm run dev
```

El servidor escucha en el puerto **3002** por defecto (`src/index.ts`). Si lo
cambias en `.env`, ajusta también las URLs de abajo.

---

## 📊 Dashboard

El dashboard es un único archivo HTML (`dashboard_inventario.html`) que sirve la
propia API, sin build de frontend y sin dependencias externas.

Con el servidor en marcha, abre:

```
http://127.0.0.1:3002/dashboard_inventario.html
```

No lo abras con doble clic. El archivo usa `window.location.origin` para llamar a
la API, así que necesita servirse desde el mismo origen; abierto como `file://`
las peticiones fallan por CORS.

Qué muestra:

- Selector global de sede, recordado por sesión.
- KPIs de agotados y críticos por sede.
- Tabla de "Agotados y riesgo de quiebre" (`STOCK_AGOTADO` y `STOCK_CRITICO`).
- Paginación que distingue filas mostradas de total real.
- Botón "Analizar con IA", que abre el agente con la sede ya seleccionada.

Ejemplos de preguntas para la ventana de IA:

- ¿Cuántos productos están agotados en esta sede y cuáles son los más críticos?
- ¿Qué SKUs están en riesgo de quiebre y qué recomiendas reponer primero?

> La carpeta `dashboard/` contiene además una app React + Vite independiente.
> Es un cliente alternativo; la demo usa el HTML servido por la API.

---

## 🤖 IA (opcional)

El repositorio trae un orquestador en `src/agent` compatible con la API de OpenAI,
así que funciona con cualquier motor local que la exponga (por ejemplo Ollama).
No está activo por defecto: la API y el dashboard funcionan sin ninguna IA.

El agente comercial de la demo usa Claude Haiku 4.5 y vive en FaroFlow, un
servicio aparte que **no forma parte de este repositorio**. El botón "Analizar
con IA" del dashboard abre ese agente con la sede ya prellenada, y la consulta
solo se envía cuando la persona lo decide.

Esta separación es deliberada: el dashboard nunca habla con un proveedor de IA
directamente. Toda consulta pasa por el servicio del agente, que exige sesión,
aísla cada organización y audita cada ejecución.

---

## 🌱 Escenarios de datos

El proyecto usa datos 100 % sintéticos. `db:seed:sintetico` limpia productos,
sucursales, inventario, ventas y compras antes de reconstruir.

### Escenario de demo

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

Incluye distribución de stock pensada para probar alertas: ~6 % agotado, ~12 %
bajo (1–5 unidades). Ambos scripts abortan si `DATABASE_URL` no apunta a una base
local.

> **Las ventas y órdenes son una foto estática: no mueven inventario.** Se
> insertan directamente en la BD sin pasar por `processVenta` ni
> `recibirOrdenCompra`, así que las 80 órdenes quedan en `PENDIENTE` y el stock
> nunca se descuenta ni se incrementa.

---

## 🔐 Autenticación y multi-inquilinato

Las rutas de inventario exigen un token con rol válido y un contexto de
organización. Sin cabecera o con un token inválido responden `401`; con un rol
fuera de la lista, `403`; y sin organización resuelta, `409`.

Cada consulta queda acotada a su organización: un inquilino no ve productos,
sedes, clientes ni ventas de otro. Las ejecuciones del agente se registran en una
tabla de auditoría con actor, modo, estado y duración.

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

| Query | Descripción | Default |
|---|---|---|
| `buscar` | Texto a buscar en el nombre | |
| `sucursal` | ID de sucursal (filtra con stock) | todas |
| `pagina` | Página de resultados | 1 |
| `limite` | Resultados por página (máx. 50) | 5 |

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
  "sucursalId": 1
}
```

`sucursalId` es opcional: si se omite, usa la primera sede con stock.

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

## 📋 Scripts útiles

| Comando | Acción |
|---|---|
| `npm run dev` | Servidor con hot-reload |
| `npm run build` | Compilar TypeScript |
| `npm run db:studio` | Abrir Prisma Studio (GUI de BD) |
| `npm run db:seed:sintetico` | Escenario extendido (1/2): 15.000 productos, 15 sedes |
| `npm run db:seed:comercial` | Escenario extendido (2/2): clientes, proveedores, ventas y órdenes |
| `npm run db:seed:admin` | Crear usuario administrador |
| `npm run db:reset` | Borrar todo y migrar desde cero |

---

## 🧪 Pruebas

```bash
npm test
```

La suite cubre aislamiento entre organizaciones, contratos de las herramientas
del agente, saneado de texto hostil, auditoría y el comportamiento del dashboard.
Las pruebas de integración necesitan PostgreSQL en marcha.

El repositorio incluye un workflow de CI con Gitleaks para detectar secretos
filtrados en cada push.

---

## 🗂️ Estructura del proyecto

```
src/
├── agent/                        # Orquestador de IA opcional
├── controllers/
│   └── inventory.controller.ts   # Lógica de negocio
├── middlewares/
│   └── error.middleware.ts       # Manejo central de errores
├── routes/
│   └── inventory.routes.ts       # Definición de rutas
├── utils/
│   └── prisma.ts                 # Singleton de Prisma
└── index.ts                      # Entrada del servidor
dashboard/
└── src/                          # Cliente React + Vite (alternativo)
dashboard_inventario.html         # Dashboard servido por la API
scripts/
└── lib/sedes.ts                  # Catálogo de sedes
prisma/
└── schema.prisma                 # Modelos de BD
tests/                            # Suite de pruebas
```

---

## 📄 Licencia

[MIT](LICENSE) © 2026 Carlos Vancor
