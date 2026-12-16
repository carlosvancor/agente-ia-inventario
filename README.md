# Agente IA de Inventario — API REST

API de inventario multi-sucursal con Express + Prisma + PostgreSQL.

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
#    OJO: si vas a consumir la API de inventario, usa .\scripts\start-https.ps1 (ver abajo)
npm run dev
```

---

## 🔒 Arranque con HTTPS (consumo de la API de inventario)

Este proyecto consume la **API de inventario** a través de
`INVENTORY_API_BASE_URL=https://localhost`, servido por Caddy con un certificado
emitido por su **CA interna**. Esa CA **no está en el almacén de confianza de
Windows**, así que Node no la reconoce por defecto.

### Cómo iniciar

```powershell
.\scripts\start-https.ps1
```

Hace lo mismo que `npm run dev`, pero define antes `NODE_EXTRA_CA_CERTS`
apuntando a la raíz de esa CA. Si arrancas con `npm run dev` a secas, el
servidor levanta, pero **toda llamada a la API de inventario falla** con:

```
TypeError: fetch failed
  cause: UNABLE_TO_GET_ISSUER_CERT_LOCALLY
```

### Por qué no está en `.env`

Node lee `NODE_EXTRA_CA_CERTS` **al arrancar**, antes de ejecutar una sola línea
de JavaScript. Este proyecto carga su configuración con `dotenv/config`
(`src/index.ts:1`), que corre después: para entonces el almacén de certificados
ya está construido y la variable se ignora. Tiene que estar en el entorno del
**proceso**, no en un archivo que se lee en tiempo de ejecución.

### Verificar que la CA existe

Ajusta la ruta a donde tengas el volumen `docker-data` del proxy local:

```powershell
Test-Path "<ruta-plataforma>\docker-data\caddy\caddy\pki\authorities\local\root.crt"
```

Si devuelve `False`, el proxy local no ha levantado Caddy con HTTPS todavía, o el
volumen de datos de Caddy se movió o se borró. El script aborta con un mensaje
claro antes de arrancar Node.

### Notas

- **No desactives la validación TLS.** `NODE_TLS_REJECT_UNAUTHORIZED=0` y
  `--insecure` la anulan para **todo el proceso**, no solo para la API de inventario.
  Confiar en una CA concreta es lo correcto; ignorar todas, no.
- **El certificado de servidor de Caddy es de vida corta** (unas 12 h) y Caddy lo
  renueva solo mientras el contenedor esté vivo. Eso es normal y no afecta al
  script: la confianza se establece contra la **raíz**, no contra la hoja.
- **La raíz interna es válida hasta 2036-05-15**, según la última verificación.
  Mientras no se borre el volumen de Caddy, no hay que hacer nada.
- **La ruta depende de dónde viva `docker-data`.** Si esa ubicación cambia, hay
  que actualizar el script, que por eso la valida y falla pronto en vez de tarde.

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
├── controllers/
│   └── inventory.controller.ts   # Lógica de negocio
├── middlewares/
│   └── error.middleware.ts       # Manejo central de errores
├── routes/
│   └── inventory.routes.ts       # Definición de rutas
├── utils/
│   └── prisma.ts                 # Singleton de Prisma
└── index.ts                      # Entrada del servidor
scripts/
└── lib/sedes.ts                  # Catálogo de sedes
prisma/
└── schema.prisma                 # Modelos de BD
```

---

## 📄 Licencia

[MIT](LICENSE) © 2026 Carlos Vancor
