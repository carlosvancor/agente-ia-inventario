import { Request, Response, NextFunction } from "express";
import { OrigenVenta } from "@prisma/client";
import { AppError } from "../utils/errors";
import type { AuthRequest } from "../middlewares/auth.middleware";
import {
  searchProducts,
  findProductBySku,
  listSucursales,
  findSucursalByCodigo,
  processVenta,
  adjustStock,
  getVentas as getVentasService,
  getVentasPOS as getVentasPOSService,
} from "../services/inventory.service";
import { leerBusqueda } from "../utils/busqueda";

// ── 0. LISTAR SUCURSALES ───────────────────────────────────────────────────────
// GET /api/sucursales
//
// La consume el dashboard para llenar sus cinco selectores de sede. Antes los
// llevaba escritos a mano y no coincidían con la base.
//
// Devuelve { data, total }: la misma envoltura que /api/clientes, para que el
// dashboard no tenga que tratar esta respuesta de forma distinta a las demás.
export const getSucursales = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sucursales = await listSucursales();
    res.json({ data: sucursales, total: sucursales.length });
  } catch (err) {
    next(err);
  }
};

/**
 * Tope de longitud del código de sede. `Sucursal.codigo` es texto sin límite en
 * el esquema, así que el límite lo pone quien lee: 32 caracteres sobran para
 * "BOG-01" y cortan una cadena de diez kilobytes antes de que toque la consulta.
 */
const MAX_CODIGO_SEDE = 32;

// ── 0b. UNA SUCURSAL POR CÓDIGO ───────────────────────────────────────────────
// GET /api/sucursales/por-codigo?codigo=BOG-01
//
// Existe para el agente, no para el dashboard: traduce el código que dice una
// persona ("¿qué hay en BOG-01?") al `sucursalId` entero que piden las
// herramientas de alertas y recomendaciones. Sin esto el modelo no tiene forma
// de hacer esa traducción, y lo que hace en su lugar es tratar el código como
// si fuera un SKU.
//
// ── Por qué 200 con `found: false` y no 404 ──────────────────────────────────
//
// Porque quien llama es un modelo que tiene que poder decir "no existe esa
// sede" con palabras. Un 404 le llega como fallo de transporte y se confunde
// con "no se pudo consultar", que es otra cosa: una es un dato, la otra una
// avería.
//
// `found: false` es además la MISMA respuesta para una sede que no existe y
// para una que existe en otra organización. No es una coincidencia afortunada:
// es lo único que puede responderse sin confirmar la existencia de sedes
// ajenas. El filtro por organización no lo pone este archivo —lo pone la
// extensión de Prisma—, así que aquí no hay rama que distinga los dos casos ni
// forma de añadirla por descuido.
export const getSucursalPorCodigo = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const crudo = req.query.codigo;
    if (typeof crudo !== "string" || crudo.trim() === "") {
      throw new AppError(400, 'Falta el parámetro "codigo".');
    }
    if (crudo.length > MAX_CODIGO_SEDE) {
      throw new AppError(400, 'El parámetro "codigo" es demasiado largo.');
    }
    const sucursal = await findSucursalByCodigo(crudo);
    res.json({ found: sucursal !== null, sucursal: sucursal ?? null });
  } catch (err) {
    next(err);
  }
};

// ── 1. BUSCAR PRODUCTOS ────────────────────────────────────────────────────────
// GET /api/buscar?buscar=aceite&sucursal=1&pagina=1&limite=5
/**
 * GET /api/buscar?buscar=&sucursal=&pagina=&limite=
 *
 * Ejemplo de respuesta (recortado a un producto y 3 sucursales):
 *
 * {
 *   "mensaje": "¡Encontrados!",
 *   "total": 15000,
 *   "pagina": 1,
 *   "totalPaginas": 3000,
 *   "data": [
 *     {
 *       "id": 782,
 *       "sku": "SKU-000782",
 *       "nombre": "[Abarrotes] Clásico Pintura x6",
 *       "precio": 412.5,
 *       "costo": 310.2,
 *       "stocks": [
 *         { "sucursalId": 1, "cantidad": 1293, "sucursal": { "nombre": "Sucursal 1" } },
 *         { "sucursalId": 4, "cantidad": 0,    "sucursal": { "nombre": "Sucursal 4" } },
 *         { "sucursalId": 9, "cantidad": 315,  "sucursal": { "nombre": "Sucursal 9" } }
 *       ],
 *       "ventasPorSucursal": [
 *         { "sucursalId": 1, "cantidad": 47 },
 *         { "sucursalId": 9, "cantidad": 3 }
 *       ]
 *     }
 *   ]
 * }
 *
 * `ventasPorSucursal` — unidades vendidas en los últimos VENTANA_ROTACION_DIAS
 * (30) agrupadas por sucursal. Campo ADITIVO: los consumidores que lo ignoren no
 * se ven afectados. Una sucursal sin ventas en la ventana NO aparece en el array
 * (no se emite con cantidad 0), y un producto sin ninguna venta recibe [].
 *
 * `sucursalId` es un NÚMERO, igual que en `stocks[].sucursalId`: el dashboard
 * cruza ambos con `===` para calcular rotación por sucursal.
 */
export const getProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Un único parser para los dos vocabularios —`buscar`/`q` y
    // `limite`/`limit`—, con el conflicto entre ambos como error explícito.
    // Antes se leía `req.query.buscar` a mano, y quien mandara `q` acababa
    // buscando la cadena vacía sin que nada fallara. Ver src/utils/busqueda.ts.
    const { buscar, sucursal, pagina, limite, contar } = leerBusqueda(
      req.query as Record<string, unknown>,
    );

    console.log(
      `🔎 ${contar ? "Contando catálogo" : `Buscando: "${buscar}"`} | ` +
        `sucursal: ${sucursal ?? "todas"} | página: ${pagina}`,
    );

    const { productos, total } = await searchProducts({
      buscar,
      sucursal,
      pagina,
      limite,
      contar,
    });

    res.json({
      mensaje: total > 0 ? "¡Encontrados!" : "No encontré nada",
      total,
      pagina,
      totalPaginas: Math.ceil(total / limite),
      data: productos,
    });
  } catch (err) {
    next(err);
  }
};

// ── 2. CONSULTAR STOCK DE UN PRODUCTO ─────────────────────────────────────────
// GET /api/stock/:sku
export const getStock = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { sku } = req.params;
    const producto = await findProductBySku(sku);

    const stockTotal = producto.stocks.reduce((acc, s) => acc + s.cantidad, 0);

    res.json({
      sku: producto.sku,
      nombre: producto.nombre,
      costo: producto.costo,
      precio: producto.precio,
      stockTotal,
      porSucursal: producto.stocks.map((s) => ({
        sucursal: s.sucursal.nombre,
        codigo: s.sucursal.codigo,
        cantidad: s.cantidad,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// ── 3. VENDER PRODUCTO ─────────────────────────────────────────────────────────
// POST /api/vender
// Body: { "sku": "PROD-001", "cantidad": 5, "sucursalId": 1 }
export const venderProducto = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { sku, cantidad, sucursalId, clienteId, origen } = req.body;

    if (!sku || typeof sku !== "string") {
      throw new AppError(400, 'Falta el campo "sku"');
    }
    const cantidadNum = parseInt(cantidad, 10);
    if (!cantidad || isNaN(cantidadNum) || cantidadNum <= 0) {
      throw new AppError(400, '"cantidad" debe ser un número entero positivo');
    }

    // clienteId es OPCIONAL: no rompe el contrato existente de /api/vender.
    const clienteIdNum =
      clienteId !== undefined && clienteId !== null && clienteId !== ""
        ? Number(clienteId)
        : undefined;
    if (clienteIdNum !== undefined && isNaN(clienteIdNum)) {
      throw new AppError(400, '"clienteId" debe ser numérico');
    }

    console.log(
      `💰 Venta: ${cantidadNum}x SKU ${sku} | sucursal: ${sucursalId ?? "primera disponible"}`,
    );

    const sucursalIdNum = sucursalId ? Number(sucursalId) : undefined;
    // El usuario alimenta el asiento del ledger, no la venta: `Venta` no tiene
    // columna de autor, pero `MovimientoInventario` sí y es donde se audita.
    const usuario = (req as AuthRequest).user;
    const { producto, stockTarget, stockActualizado } = await processVenta(
      sku,
      cantidadNum,
      sucursalIdNum,
      clienteIdNum,
      origen === "POS" ? OrigenVenta.POS : OrigenVenta.OPERATIVA,
      { usuarioId: usuario?.userId, actor: usuario?.email },
    );

    res.json({
      mensaje: "✅ ¡Venta registrada!",
      producto: producto.nombre,
      sku: producto.sku,
      sucursal: stockTarget.sucursal.nombre,
      vendidos: cantidadNum,
      stock_anterior: stockTarget.cantidad,
      stock_nuevo: stockActualizado.cantidad,
      total_cobrado: +(producto.precio * cantidadNum).toFixed(2),
    });
  } catch (err) {
    next(err);
  }
};

// ── 4. AJUSTE MANUAL DE STOCK ─────────────────────────────────────────────────
// PATCH /api/stock/ajustar
// Body: { "sku": "PROD-001", "sucursalId": 1, "cantidad": 100 }
export const ajustarStock = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { sku, sucursalId, cantidad, version, motivo } = req.body;

    if (!sku || !sucursalId || cantidad === undefined) {
      throw new AppError(400, "Faltan campos: sku, sucursalId, cantidad");
    }
    const cantidadNum = parseInt(cantidad, 10);
    if (isNaN(cantidadNum) || cantidadNum < 0) {
      throw new AppError(400, '"cantidad" debe ser un número entero >= 0');
    }

    // `version` es opcional: enviarla activa el control de concurrencia (409 si
    // otro escribió en medio); omitirla mantiene el comportamiento anterior.
    let versionNum: number | undefined;
    if (version !== undefined) {
      versionNum = parseInt(version, 10);
      if (isNaN(versionNum) || versionNum < 0) {
        throw new AppError(400, '"version" debe ser un número entero >= 0');
      }
    }

    const usuario = (req as AuthRequest).user;

    const { producto, inventario } = await adjustStock(
      sku,
      Number(sucursalId),
      cantidadNum,
      {
        version: versionNum,
        motivo:
          typeof motivo === "string" && motivo.trim()
            ? motivo.trim()
            : undefined,
        usuarioId: usuario?.userId,
        actor: usuario?.email,
      },
    );

    res.json({
      mensaje: "✅ Stock ajustado",
      sku: producto.sku,
      nombre: producto.nombre,
      sucursalId: inventario.sucursalId,
      stock_nuevo: inventario.cantidad,
      version: inventario.version,
    });
  } catch (err) {
    next(err);
  }
};

// ── 5. HISTORIAL DE VENTAS ─────────────────────────────────────────────────────
// GET /api/ventas?limit=20   (acepta también ?limite= por compatibilidad)
export const getVentas = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const raw = req.query.limit ?? req.query.limite;
    const limit = Math.min(100, Math.max(1, Number(raw || 20)));

    const data = await getVentasService(limit);
    res.json(data);
  } catch (err) {
    next(err);
  }
};

// ── 6. VENTAS POS DEL DÍA (MÓD 06) ─────────────────────────────────────────────
// GET /api/ventas/pos?fecha=YYYY-MM-DD&sucursalId=...
export const getVentasPos = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const fecha = req.query.fecha ? String(req.query.fecha) : undefined;
    const sucursalId = req.query.sucursalId
      ? Number(req.query.sucursalId)
      : undefined;
    res.json(await getVentasPOSService(fecha, sucursalId));
  } catch (err) {
    next(err);
  }
};
