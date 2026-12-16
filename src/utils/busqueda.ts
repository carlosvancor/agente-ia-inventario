import { AppError } from "./errors";

/**
 * Los parámetros de una búsqueda de productos, leídos una sola vez.
 *
 * ── Por qué existe este archivo ──────────────────────────────────────────────
 *
 * Porque el defecto que FC-C2.1 corrige nació de tener dos vocabularios. El
 * controlador leía `buscar` y `limite`; la herramienta del agente mandaba `q` y
 * `limit`. Como `String(undefined || "")` es cadena vacía, la herramienta no
 * fallaba: buscaba el término vacío y devolvía las primeras filas del catálogo
 * como si fueran el resultado. Nadie vio nada raro porque siempre había datos.
 *
 * Un parser único es lo que impide que vuelva a pasar: hay un solo sitio donde
 * se decide qué nombres se aceptan, y quien mande otro se lleva un 400 en vez
 * de un catálogo.
 */

/** Tope duro de filas por página. El mismo que ya aplicaba el controlador. */
export const LIMITE_MAXIMO = 50;
/** Filas por página si no se pide otra cosa. */
export const LIMITE_POR_DEFECTO = 5;

export interface Busqueda {
  /** El término, ya recortado. Vacío solo si `contar` es true. */
  buscar: string;
  limite: number;
  pagina: number;
  sucursal?: number;
  /**
   * Modo conteo: no se filtra por término y solo interesa el total.
   *
   * Existe porque el panel necesita saber cuántos productos hay en el catálogo,
   * y antes lo conseguía con una búsqueda vacía — el mismo agujero que este
   * bloque cierra. Pedirlo explícitamente separa "quiero contar" de "olvidé el
   * término", que es justo lo que antes no se distinguía.
   */
  contar: boolean;
}

/**
 * Lee un parámetro que admite dos nombres.
 *
 * ── Por qué dos valores distintos son un error y no una preferencia ──────────
 *
 * Si llegan `buscar=taladro` y `q=martillo`, cualquier orden de precedencia que
 * se elija deja a la mitad de los clientes buscando otra cosa sin enterarse.
 * Un 400 que nombra el conflicto es la única respuesta que no adivina.
 */
function unParametro(
  query: Record<string, unknown>,
  canonico: string,
  legado: string,
): string | undefined {
  const a = query[canonico];
  const b = query[legado];
  const texto = (v: unknown) => (typeof v === "string" ? v : v === undefined ? undefined : String(v));
  const va = texto(a);
  const vb = texto(b);

  if (va !== undefined && vb !== undefined) {
    if (va.trim() !== vb.trim()) {
      throw new AppError(
        400,
        `parámetro ambiguo: "${canonico}" y "${legado}" llegaron con valores distintos`,
      );
    }
    return va;
  }
  return va ?? vb;
}

/** Entero positivo acotado. Un valor fuera de rango se rechaza, no se adivina. */
function entero(
  valor: string | undefined,
  nombre: string,
  porDefecto: number,
  maximo: number,
): number {
  if (valor === undefined || valor.trim() === "") return porDefecto;
  // Solo digitos: `Number("1e3")` es 1000 y es entero, pero quien escribe
  // "1e3" en una query casi seguro se equivoco. Aceptarlo seria adivinar.
  const n = /^\d+$/.test(valor.trim()) ? Number(valor) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    throw new AppError(400, `"${nombre}" debe ser un entero positivo`);
  }
  // Se recorta al máximo en vez de rechazar: pedir más de lo que hay es una
  // petición razonable, y el tope lo pone el servidor. Pedir cero o un decimal
  // no lo es, y por eso eso sí se rechaza.
  return Math.min(n, maximo);
}

/**
 * Interpreta la query de una búsqueda de productos.
 *
 * Acepta el vocabulario canónico (`buscar`, `limite`) y el legado (`q`,
 * `limit`) mientras queden clientes que lo usen. `pagina` y `sucursal` no
 * tienen alias: nunca los tuvieron.
 *
 * ── Claves desconocidas ──────────────────────────────────────────────────────
 *
 * Se ignoran, no se rechazan. Es la decisión contraria a la del cuerpo de la
 * API interna, y el motivo es que aquí hay clientes que ya existen: un
 * navegador que arrastre un `utm_source` no debe llevarse un 400. Lo que no se
 * ignora es un parámetro CONOCIDO con valor inválido.
 */
export function leerBusqueda(query: Record<string, unknown>): Busqueda {
  const contar = String(query.contar ?? "") === "1" || query.contar === "true";

  const bruto = unParametro(query, "buscar", "q");
  const buscar = (bruto ?? "").trim().replace(/\s+/g, " ");

  // Sin término no se busca. Antes, una consulta vacía devolvía el catálogo
  // paginado, que es lo que hacía que el fallo de la herramienta pasara
  // inadvertido durante meses.
  if (!contar && buscar === "") {
    throw new AppError(
      400,
      "missing_required_param: hace falta un término de búsqueda. " +
        'Para contar el catálogo entero usa "contar=1".',
    );
  }

  const limite = entero(
    unParametro(query, "limite", "limit"),
    "limite",
    LIMITE_POR_DEFECTO,
    LIMITE_MAXIMO,
  );
  const pagina = entero(
    typeof query.pagina === "string" ? query.pagina : undefined,
    "pagina",
    1,
    Number.MAX_SAFE_INTEGER,
  );

  const sucursalBruto = typeof query.sucursal === "string" ? query.sucursal : undefined;
  const sucursal =
    sucursalBruto === undefined || sucursalBruto.trim() === ""
      ? undefined
      : entero(sucursalBruto, "sucursal", 0, Number.MAX_SAFE_INTEGER);

  return { buscar, limite, pagina, sucursal, contar };
}
