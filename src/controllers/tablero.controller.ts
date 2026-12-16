import { Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import type { AuthRequest } from "../middlewares/auth.middleware";
import { listarAlertasConTotal } from "../services/alertas.service";
import { listarRecomendaciones } from "../services/recomendaciones.service";
import type { TipoAlerta, EstadoAlerta, TipoRecomendacion, EstadoRecomendacion } from "@prisma/client";

/**
 * Lectura del centro de alertas y del tablero de recomendaciones.
 *
 * Solo lectura. Los estados se cambian desde los servicios —y por ahora solo
 * desde código—; abrir por HTTP la escritura de una alerta permitiría cerrar a
 * mano un problema que sigue existiendo, que es lo contrario de lo que el
 * centro de alertas sirve.
 *
 * ── Qué NO sale por aquí ─────────────────────────────────────────────────────
 *
 * `clienteId`. Una alerta de cliente inactivo apunta a una persona, y el
 * consumidor de esta ruta —incluido el agente— no necesita saber a cuál para
 * explicar que hay clientes que dejaron de comprar. Los textos de `causaRaiz` ya
 * se escribieron sin nombres ni contactos desde el Bloque 1B, y hay una prueba
 * que lo verifica; omitir el id cierra también la vía indirecta.
 */

const TIPOS_ALERTA: TipoAlerta[] = [
  "STOCK_CRITICO", "STOCK_AGOTADO", "STOCK_EXCESIVO", "VENTAS_EN_CAIDA",
  "MARGEN_BAJO", "CLIENTE_INACTIVO", "RESERVA_ESTANCADA", "CUARENTENA_PROLONGADA",
];
const ESTADOS_ALERTA: EstadoAlerta[] = [
  "NUEVA", "EN_PROCESO", "RESUELTA", "DESCARTADA", "NO_APLICA",
];
const TIPOS_RECOMENDACION: TipoRecomendacion[] = [
  "TRASLADO", "REPOSICION", "REVISION_PRECIO", "LIQUIDAR_STOCK",
  "REACTIVAR_CLIENTE", "LIBERAR_RESERVA", "RESOLVER_CUARENTENA",
];
const ESTADOS_RECOMENDACION: EstadoRecomendacion[] = [
  "NUEVA", "EN_PROCESO", "APLICADA", "DESCARTADA", "FALLIDA",
];

/** Lee un entero de la query, o lanza 400. */
function entero(valor: unknown, nombre: string, min: number, max: number): number | undefined {
  if (valor === undefined) return undefined;
  const n = Number(valor);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError(400, `"${nombre}" debe ser un entero entre ${min} y ${max}`);
  }
  return n;
}

/** Comprueba que el valor esté entre los admitidos, o lanza 400. */
function unoDe<T extends string>(valor: unknown, nombre: string, validos: T[]): T | undefined {
  if (valor === undefined) return undefined;
  const v = String(valor);
  if (!validos.includes(v as T)) {
    throw new AppError(400, `"${nombre}" no es válido`);
  }
  return v as T;
}

/** Tope de valores en un filtro de lista. Hay ocho tipos; más de tres no filtra. */
const MAX_EN_LISTA = 3;

/**
 * La variante de lista de `unoDe`: varios valores, todos del vocabulario.
 *
 * ── Por qué acepta dos formas de entrada ───────────────────────────────────
 *
 * Porque le llegan dos clientes distintos y cada uno tiene la suya. La puerta
 * interna pasa un `string[]` —`Request["query"]` lo admite—, y una petición HTTP
 * de verdad trae `?tipos=A,B`, porque un parámetro de query es texto. Admitir
 * las dos no es superficie extra: es la forma real de los dos llamadores.
 *
 * ── Y por qué rechaza en vez de recortar ───────────────────────────────────
 *
 * Un valor inválido invalida la consulta entera. Filtrarlo en silencio daría un
 * resultado que parece correcto y contesta otra pregunta. Los duplicados también
 * se rechazan: deduplicar cambiaría el tope —cuatro copias son cuatro elementos
 * antes y uno después—, y entonces la misma petición pasaría o no según el orden
 * de las dos operaciones.
 */
function variosDe<T extends string>(
  valor: unknown,
  nombre: string,
  validos: T[],
): T[] | undefined {
  if (valor === undefined) return undefined;

  const crudo = Array.isArray(valor)
    ? valor
    : String(valor)
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x !== "");

  if (crudo.length === 0) throw new AppError(400, `"${nombre}" no puede estar vacío`);
  if (crudo.length > MAX_EN_LISTA) {
    throw new AppError(400, `"${nombre}" admite hasta ${MAX_EN_LISTA} valores`);
  }

  const salida: T[] = [];
  for (const elemento of crudo) {
    if (typeof elemento !== "string") {
      throw new AppError(400, `"${nombre}" solo admite textos`);
    }
    const v = elemento.trim();
    if (v.length === 0 || v.length > 40) {
      throw new AppError(400, `"${nombre}" solo admite textos de 1 a 40 caracteres`);
    }
    const n = v.toUpperCase() as T;
    if (!validos.includes(n)) throw new AppError(400, `"${nombre}" no es válido`);
    if (salida.includes(n)) throw new AppError(400, `"${nombre}" trae valores repetidos`);
    salida.push(n);
  }
  return salida;
}

/**
 * GET /api/alertas
 *
 * Ordenadas por impacto económico, que es como hay que mirarlas: lo que más
 * cuesta primero.
 */
export const listarAlertasController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const q = req.query as Record<string, unknown>;

    // Mutuamente excluyentes, y se rechaza en vez de aplicar precedencia: una
    // precedencia silenciosa deja a quien lee el resultado sin saber cuál ganó.
    // La herramienta ya lo rechaza en `validar()`; esto cubre el endpoint HTTP,
    // que se puede llamar directamente.
    if (q.tipo !== undefined && q.tipos !== undefined) {
      throw new AppError(400, 'usa "tipo" para uno o "tipos" para varios, no los dos');
    }

    const { alertas, totalCount, porTipo } = await listarAlertasConTotal({
      sucursalId: entero(q.sucursalId, "sucursalId", 1, Number.MAX_SAFE_INTEGER),
      tipo: unoDe(q.tipo, "tipo", TIPOS_ALERTA),
      tipos: variosDe(q.tipos, "tipos", TIPOS_ALERTA),
      estado: unoDe(q.estado, "estado", ESTADOS_ALERTA),
      soloAbiertas: q.soloAbiertas === "true",
      limite: entero(q.limite, "limite", 1, 100) ?? 20,
    });

    // ── Por qué hacen falta tres números y no uno ─────────────────────────────
    //
    // `total` valía `alertas.length`, es decir el tamaño de la PÁGINA, medido
    // después del `take`. Con 66 alertas abiertas en una sede y un tope de 20,
    // decía 20. Un consumidor que lea una clave llamada "total" y responda "hay
    // 20 alertas" no se equivoca: le dimos ese número con ese nombre. Pasó de
    // verdad, con una persona delante.
    //
    // `total` pasa a ser el total, que es lo que su nombre promete. La clave se
    // conserva en vez de retirarse porque puede haber consumidores que no se
    // ven desde este repositorio; ninguno de los identificados la lee.
    //
    // `partial` existe porque un consumidor NO puede deducir que le falta algo:
    // veinte filas con un total de veinte son indistinguibles de veinte filas
    // con un total de sesenta y seis si nadie se lo dice.
    // ── Por qué el reparto por tipo viaja además del total ────────────────────
    //
    // Porque `totalCount` dice cuántas y no de qué, y la página no lo deja
    // deducir: va por impacto económico, así que se llena de sobrestocks y deja
    // fuera los quiebres. Con estos dos mapas, un consumidor puede decir "26
    // agotados y 14 críticos, y 19 millones parados en sobrestock" ANTES de
    // enumerar tres filas que probablemente sean las tres de lo mismo.
    //
    // Sólo los tipos PRESENTES. Un tipo ausente vale cero, y gastar espacio en
    // afirmar que algo no existe no ayuda a decidir nada.
    //
    // `_sum` llega como `number | null`: null cuando el grupo está vacío, que
    // aquí no puede pasar —`groupBy` no emite grupos sin filas—, pero el tipo lo
    // admite y se resuelve a 0 en vez de dejar que viaje un null que el
    // consumidor tendría que interpretar. Se redondea a entero: son pesos, y los
    // decimales de un acumulado de millones son ruido.
    const countsByType: Record<string, number> = {};
    const impactByType: Record<string, number> = {};
    for (const fila of porTipo) {
      countsByType[fila.tipo] = fila._count._all;
      impactByType[fila.tipo] = Math.round(fila._sum.impactoEstimado ?? 0);
    }

    res.json({
      total: totalCount,
      totalCount,
      rowsCount: alertas.length,
      partial: totalCount > alertas.length,
      countsByType,
      impactByType,
      data: alertas.map(({ clienteId, ...a }) => a),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/recomendaciones
 *
 * Las acciones propuestas, ordenadas por puntuación. Cada una responde las
 * cuatro preguntas —por qué, qué hacer, qué pasa si no, qué alternativas— que
 * son justamente lo que hace falta para explicarlas.
 */
export const listarRecomendacionesController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const q = req.query as Record<string, unknown>;
    const { recomendaciones, totalCount } = await listarRecomendaciones({
      sucursalId: entero(q.sucursalId, "sucursalId", 1, Number.MAX_SAFE_INTEGER),
      tipo: unoDe(q.tipo, "tipo", TIPOS_RECOMENDACION),
      estado: unoDe(q.estado, "estado", ESTADOS_RECOMENDACION),
      soloAbiertas: q.soloAbiertas === "true",
      limite: entero(q.limite, "limite", 1, 100) ?? 20,
    });

    // ── El mismo defecto que ya se corrigió en alertas, veinte líneas arriba ──
    //
    // `total` valía `recomendaciones.length`, es decir el tamaño de la PÁGINA,
    // medido después del `take`. Con el tope de 20 que impone la puerta interna,
    // una sede con sesenta y seis recomendaciones abiertas habría dicho 20. En
    // alertas eso llegó a una persona en forma de "Hay 20 alertas abiertas", y
    // aquí no había llegado todavía sólo porque nadie ha preguntado por
    // recomendaciones desde la pantalla.
    //
    // `total` pasa a ser el total, que es lo que su nombre promete. La clave se
    // conserva en vez de retirarse porque puede haber consumidores que no se ven
    // desde este repositorio; ninguno de los identificados la lee.
    //
    // `data` sigue siendo un array con los mismos campos: lo que lee el agente
    // local no cambia, y los tres campos nuevos son aditivos.
    res.json({
      total: totalCount,
      totalCount,
      rowsCount: recomendaciones.length,
      partial: totalCount > recomendaciones.length,
      data: recomendaciones.map(({ clienteId, ...r }) => r),
    });
  } catch (err) {
    next(err);
  }
};
