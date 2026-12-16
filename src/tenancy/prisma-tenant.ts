import { Prisma } from "@prisma/client";
import { exigirTenant, esGlobal } from "./contexto";

/**
 * La extensión que acota toda consulta a su organización.
 *
 * ── Por qué una extensión y no una capa de repositorio ───────────────────────
 *
 * Un repositorio solo protege lo que pasa por él. Con 109 llamadas a `prisma.*`
 * repartidas en 13 archivos, la garantía sería "nadie se saltó la capa": una
 * promesa sobre el comportamiento futuro de personas. Y el modo de fallo es
 * silencioso — la consulta que se salta el filtro no rompe nada, simplemente
 * devuelve los datos de todos los clientes.
 *
 * La extensión intercepta la operación dentro del cliente. No hay forma de
 * llamar a `prisma.producto.findMany()` sin pasar por aquí, porque `prisma`
 * **es** el cliente extendido. La protección deja de depender de la disciplina.
 *
 * ── Cómo se filtran las operaciones por clave única ──────────────────────────
 *
 * `findUnique`, `update` y `delete` exigen un campo único en su `where`, así
 * que podría parecer que no admiten `organizationId`. Sí lo admiten: desde
 * Prisma 5 (`extendedWhereUnique`, aquí 6.19) el `where` de esas operaciones
 * acepta filtros adicionales no únicos siempre que haya al menos uno único.
 *
 * Importa que sea así y no un post-filtrado: un `delete` solo se puede corregir
 * ANTES de ejecutarse. Comprobar después a quién pertenecía la fila llega tarde.
 *
 * Consecuencia buscada: un id de otra organización deja de encontrar fila. Para
 * `findUnique` eso es `null`; para `update` y `delete`, el error P2025 de
 * Prisma, el mismo que da un id inexistente. Desde fuera, los datos ajenos no
 * existen — que es justo lo que debe parecer.
 */

/**
 * Los 16 modelos con `organizationId`.
 *
 * `Rol`, `Permiso` y `RolesPermisos` no lo son: son catalogo compartido.
 * `Organizacion` y `OrganizacionExterna` tampoco: se consultan ANTES de que
 * exista contexto, y son justamente lo que lo establece.
 */
export const MODELOS_CON_TENANT = new Set([
  "Usuario",
  "Sucursal",
  "Producto",
  "Inventario",
  "MovimientoInventario",
  "Venta",
  "Cliente",
  "Proveedor",
  "OrdenCompra",
  "DetalleCompra",
  "CIMetrics",
  "Alerta",
  "Recomendacion",
  "Traslado",
  "AuditoriaEjecucion",
  "AuditoriaConsulta",
]);

/** Operaciones cuyo `where` acota la fila. Incluye las de clave única. */
const CON_WHERE = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
]);

/** Operaciones que crean filas: la organización se FIJA, no se filtra. */
const CREAN = new Set(["create", "createMany", "createManyAndReturn"]);

type Args = Record<string, unknown>;

/** Añade `organizationId` al `where`, conservando lo que ya hubiera. */
function acotar(args: Args, organizationId: string): Args {
  const where = (args.where ?? {}) as Record<string, unknown>;
  return { ...args, where: { ...where, organizationId } };
}

/**
 * Qué modelo hay al otro lado de cada relación, por modelo.
 *
 * Sale del DMMF que genera Prisma a partir del esquema, así que no hay una
 * segunda lista que mantener sincronizada: si mañana se añade una relación,
 * aparece aquí sola.
 */
const RELACIONES: Record<string, Record<string, string>> = {};
for (const modelo of Prisma.dmmf.datamodel.models) {
  const campos: Record<string, string> = {};
  for (const campo of modelo.fields) {
    if (campo.kind === "object") campos[campo.name] = campo.type;
  }
  RELACIONES[modelo.name] = campos;
}

/**
 * Fija la organización en los datos a crear, pisando lo que traigan, y baja
 * también a las creaciones anidadas.
 *
 * ── Por qué hace falta bajar ─────────────────────────────────────────────────
 *
 * `prisma.ordenCompra.create({ data: { ..., detalles: { create: [...] } } })`
 * crea filas de DOS modelos en una llamada. Fijar la organización solo en el
 * nivel de arriba dejaba los `DetalleCompra` con el valor por defecto vacío, y
 * la clave foránea los rechazaba: 56 fallos en las suites, todos con el mismo
 * mensaje.
 *
 * Conviene ver el lado bueno de ese fallo: sin la clave foránea, esas filas se
 * habrían escrito con una organización vacía y nadie se habría enterado hasta
 * que un cliente viera datos de otro. El error ruidoso es la red funcionando.
 *
 * ── Por qué se consulta el DMMF y no se inyecta a ciegas ─────────────────────
 *
 * Porque no todas las relaciones llevan a un modelo con inquilino. `Usuario`
 * apunta a `Rol`, que es catálogo compartido; meterle un `organizationId` sería
 * un campo desconocido y un error en tiempo de ejecución. Se resuelve el modelo
 * de destino y solo se baja si está en la lista.
 *
 * Pisar y no validar es deliberado: si alguien pasa un `organizationId` ajeno,
 * lo correcto es que la fila nazca en SU organización, no un error que invite a
 * reintentar. El dato del llamante nunca decide el inquilino.
 */
function fijar(
  modelo: string,
  datos: unknown,
  organizationId: string,
  /**
   * `false` para un payload de `update`: ahi NO se toca la organizacion de la
   * fila -cambiarla la moveria de inquilino- pero si hay que bajar a las
   * creaciones anidadas, que son filas nuevas y necesitan la suya.
   */
  fijarRaiz = true,
): unknown {
  if (Array.isArray(datos)) {
    return datos.map((d) => fijar(modelo, d, organizationId, fijarRaiz));
  }
  if (datos === null || typeof datos !== "object") return datos;

  const salida: Args = fijarRaiz
    ? { ...(datos as Args), organizationId }
    : { ...(datos as Args) };
  const relaciones = RELACIONES[modelo] ?? {};

  for (const [campo, valor] of Object.entries(salida)) {
    const hijo = relaciones[campo];
    if (!hijo || !MODELOS_CON_TENANT.has(hijo)) continue;
    if (valor === null || typeof valor !== "object") continue;

    const anidado = { ...(valor as Args) };
    // `connect` apunta a filas que ya existen: la extensión ya las acotó cuando
    // se leyeron, y añadirles la organización aquí sería un campo de más.
    for (const verbo of ["create", "createMany", "connectOrCreate"] as const) {
      if (!(verbo in anidado)) continue;
      if (verbo === "createMany") {
        const cm = { ...(anidado.createMany as Args) };
        cm.data = fijar(hijo, cm.data, organizationId);
        anidado.createMany = cm;
      } else if (verbo === "connectOrCreate") {
        const coc = anidado.connectOrCreate;
        const uno = (c: Args) => ({ ...c, create: fijar(hijo, c.create, organizationId) });
        anidado.connectOrCreate = Array.isArray(coc)
          ? coc.map((c) => uno(c as Args))
          : uno(coc as Args);
      } else {
        anidado.create = fijar(hijo, anidado.create, organizationId);
      }
    }
    salida[campo] = anidado;
  }
  return salida;
}

export const extensionTenant = Prisma.defineExtension({
  name: "inventario-tenant",
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (!MODELOS_CON_TENANT.has(model)) return query(args);

        // El contexto global explícito —login, catálogo de roles, alta de
        // organizaciones— pasa sin filtro. Es la única vía, se llama
        // `sinTenantPorqueEsGlobal` y sus usos los cuenta una prueba.
        if (esGlobal()) return query(args);

        // Falla cerrado: sin organización no hay consulta, ni siquiera de
        // lectura. Una lectura sin filtro ES la fuga.
        const org = exigirTenant(`${model}.${operation}`);
        const a = (args ?? {}) as Args;

        // `query` viene tipado para el modelo concreto que Prisma dedujo, y
        // aquí se atiende a los quince a la vez: ninguna firma concreta
        // encajaría. Se ensancha en UN punto, nombrado, en vez de salpicar
        // `as never` por cada rama.
        const ejecutar = query as unknown as (x: Args) => Promise<unknown>;

        if (CON_WHERE.has(operation)) {
          const conFiltro = acotar(a, org);
          // `update` y `updateMany` pueden traer creaciones anidadas en `data`
          // -por ejemplo, anadir lineas a una orden existente-. Esas filas son
          // nuevas y necesitan su organizacion; la de la fila que se actualiza
          // no se toca.
          if ("data" in conFiltro && conFiltro.data !== undefined) {
            conFiltro.data = fijar(model, conFiltro.data, org, false);
          }
          return ejecutar(conFiltro);
        }

        if (CREAN.has(operation)) {
          return ejecutar({ ...a, data: fijar(model, a.data, org) });
        }

        if (operation === "upsert") {
          return ejecutar({
            ...acotar(a, org),
            create: fijar(model, a.create, org),
            update: fijar(model, a.update, org, false),
          });
        }

        // Operación desconocida: no se adivina. Es la postura correcta para
        // algo que decide quién ve qué. Si Prisma añade una operación nueva,
        // esto rompe en la primera llamada en vez de servir datos sin filtrar.
        throw new Error(
          `⛔ Operación "${operation}" sobre "${model}" no está contemplada por ` +
            `la extensión de tenancy. Añádela en src/tenancy/prisma-tenant.ts ` +
            `antes de usarla.`,
        );
      },
    },
  },
});
