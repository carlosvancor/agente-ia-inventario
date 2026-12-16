# Hardening de seguridad + IA (paso demo → producción)

Resumen de los cambios de seguridad, cómo configurarlos por ENV y cómo funcionan
los nuevos skills del Agente IA.

---

## 1. Cambios de seguridad (backend)

| Cambio | Archivo | Efecto |
|---|---|---|
| **JWT fail-fast** | `src/utils/auth.ts` | En producción, si falta `JWT_SECRET`, el servidor **no arranca** (`process.exit(1)`). Nunca se firma con secreto por defecto en prod. |
| **AUTH_ENFORCED por defecto en prod** | `src/utils/auth.ts` | Si `AUTH_ENFORCED` no se define, el default es **true en producción** y false en desarrollo. |
| **Enforcement extendido** | `routes/{inventory,clientes,reportes,proveedores,compras}.routes.ts` | Con enforcement activo, **todas** las rutas de negocio exigen sesión (antes varias eran públicas). Escrituras siguen pidiendo rol. |
| **Rate limiting** | `src/middlewares/rate-limit.middleware.ts` + `index.ts`, `auth.routes.ts`, `agente.routes.ts` | Límite global por IP, login (anti fuerza bruta) y agente (protege costo de tokens). |
| **Límite de body** | `src/index.ts` | `express.json({ limit: "1mb" })` — evita DoS por payload grande. |
| **XSS dashboard** | `dashboard_inventario.html` | Se escapan (`esc()`) nombres/SKU en las pestañas antiguas (buscar, ver stock, ajustar). |
| **Gate de login** | `config.ts` (`authRequired`) + dashboard `loadConfig` | Si el backend exige auth, el dashboard empuja al login. |

> **Rutas públicas asumidas (a propósito):** `/health` (monitoreo) y `POST /api/auth/login` (para poder iniciar sesión). Todo lo demás queda tras auth cuando `AUTH_ENFORCED=true`.
>
> **Pendiente (otro sprint):** dinero en `Float` → migrar a `Decimal`. No se cambió aquí.
>
> **Nota de alcance:** el producto son **7 módulos + Agente IA** (Inventario, Ventas, Reportes, Usuarios/Roles, Compras, POS, CRM). No incluye módulo de Factura Electrónica; cualquier integración con un PAC se haría como proyecto aparte.

## 2. Configuración por ENV

```
# Auth
JWT_SECRET=          # OBLIGATORIO en producción (el server no arranca sin él)
AUTH_ENFORCED=       # vacío = true en prod / false en dev; "true"/"false" para forzar

# Rate limiting (peticiones por minuto; vacío = defaults)
RATE_LIMIT_GLOBAL=   # default 120 (prod) / 1000 (dev)
RATE_LIMIT_LOGIN=    # default 10 (prod) / 100 (dev)
RATE_LIMIT_AGENTE=   # default 20 (prod) / 200 (dev)

# IA
CLAUDE_API_KEY=      # secreto backend (sin ella, /api/agente responde 503)
CLAUDE_MODEL=        # default claude-haiku-4-5-20251001
```

## 3. Agente IA con skills (function calling)

El Agente ya **no envía volcados grandes** (40 productos + 20 clientes) en cada
consulta. Ahora usa **tool use**: el modelo elige un skill, el backend ejecuta la
consulta y devuelve **solo lo necesario**. Esto reduce datos expuestos, tokens y
permite auditar cada llamada.

**Skills de prioridad alta implementados** (`src/services/ia.service.ts`):

| Skill | Parámetros | Servicio |
|---|---|---|
| `consultar_stock` | `sku`, `sucursalId?` | `findProductBySku` |
| `buscar_productos` | `texto`, `limite?` | `searchProducts` |
| `productos_bajo_stock` | `umbral`, `sucursalId?` | `getProductosBajoStock` |
| `resumen_ventas_hoy` | `sucursalId?` | `getResumenVentasHoy` |

*Pendientes (TODO en el código):* CRM (`top_clientes`, `ventas_de_cliente`),
Compras (`ordenes_pendientes`), Reportes (`rotacion`, `stock_valorizado`).

**Seguridad IA:**
- Key solo backend, por ENV, nunca en frontend ni logs.
- `POST /api/agente`: rate-limit + enforcement (auth con `AUTH_ENFORCED=true`).
- **Auditoría** (`registrarUsoIA`): log estructurado `{tipo:"ia_audit", usuario, skills, tokensIn, tokensOut, promptLen}` — **no** guarda el contenido del prompt (solo longitud), para no registrar PII.
- Timeout de 15 s en la llamada a Claude (`AbortController`).

## 4. Verificación (smoke test)

- Fail-fast: `NODE_ENV=production` sin `JWT_SECRET` → exit 1. ✅
- Enforcement: con `AUTH_ENFORCED=true`, `/api/buscar|clientes|agente` → 401 sin token, 200 con token; `/health` público. ✅
- Skills IA: requieren `CLAUDE_API_KEY` real para probar la respuesta end-to-end (el cableado compila y la ruta responde 401/503 según corresponda).
