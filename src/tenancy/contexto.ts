import { AsyncLocalStorage } from "node:async_hooks";

/**
 * La organización dueña de la petición en curso.
 *
 * ── Por qué un contexto y no un parámetro ────────────────────────────────────
 *
 * Es la misma decisión que FC-A1 tomó para la identidad humana, por el mismo
 * motivo y con más peso: hay 109 llamadas a `prisma.*` repartidas en 13
 * archivos. Pasar `organizationId` por firma obliga a tocarlas todas y, peor,
 * deja que la próxima se escriba sin él. Una consulta a la que se le olvida el
 * filtro no falla: **devuelve los datos de todos los clientes**, y lo hace en
 * silencio.
 *
 * Con el contexto, el filtro lo pone la extensión de Prisma
 * (`prisma-tenant.ts`) leyendo de aquí. Una consulta nueva nace filtrada porque
 * su autor no participa en el filtrado.
 *
 * ── Qué NO resuelve ──────────────────────────────────────────────────────────
 *
 * Las 13 consultas `$queryRaw` del proyecto. Prisma no las interpreta, así que
 * ninguna extensión puede inyectarles nada: llevan su `WHERE organization_id` a
 * mano y `tests/tenancy-raw-sql.test.ts` vigila que ninguna nueva se escape.
 */

/** Lo que identifica al inquilino durante una petición. */
export interface ContextoTenant {
  organizationId: string;
}

const almacen = new AsyncLocalStorage<ContextoTenant>();

/**
 * Error de tenancy. Existe como clase propia para que la capa HTTP pueda
 * distinguirlo de un fallo de negocio y responder 401/409 en vez de 500.
 */
export class TenantAusenteError extends Error {
  readonly codigo = "tenant_ausente";
  constructor(detalle: string) {
    super(`⛔ Sin organización en el contexto: ${detalle}`);
    this.name = "TenantAusenteError";
  }
}

/**
 * Ejecuta `fn` con todas sus consultas acotadas a esta organización.
 *
 * ── Por qué el `await` de dentro no es decorativo ────────────────────────────
 *
 * Las promesas de Prisma son PEREZOSAS: `prisma.cliente.create(...)` no lanza
 * la consulta, devuelve un objeto que la lanza cuando alguien la espera. Con
 * `almacen.run(ctx, fn)` a secas, un `fn` que DEVUELVE esa promesa sin
 * esperarla —`() => prisma.cliente.create(...)`, la forma más natural de
 * escribirlo— sale de `run` antes de que la consulta arranque, y la consulta
 * acaba ejecutándose en el contexto de FUERA.
 *
 * El modo de fallo es el peor posible: no hay error. La fila se escribe, pero
 * en la organización equivocada, y se lee desde la equivocada también, así que
 * todo parece coherente. Se detectó porque una prueba de aislamiento no
 * encontraba lo que ella misma acababa de sembrar.
 *
 * Envolver en `async` y esperar DENTRO ancla la ejecución al contexto, sea cual
 * sea la forma en que quien llama escriba su función.
 */
export function conTenant<T>(organizationId: string, fn: () => Promise<T>): Promise<T> {
  const id = (organizationId ?? "").trim();
  if (!id) {
    throw new TenantAusenteError("se intentó abrir un contexto con id vacío");
  }
  return almacen.run({ organizationId: id }, async () => await fn());
}

/** La organización del contexto, o `null` fuera de uno. */
export function tenantActual(): string | null {
  return almacen.getStore()?.organizationId ?? null;
}

/**
 * La organización del contexto, o error.
 *
 * Es la forma que usa la extensión de Prisma. Falla cerrado a propósito: la
 * alternativa —seguir sin filtro— convierte la ausencia de contexto en una
 * consulta que cruza organizaciones, que es exactamente el fallo que este
 * bloque existe para impedir.
 */
export function exigirTenant(operacion: string): string {
  const id = tenantActual() ?? tenantPorDefecto();
  if (!id) {
    throw new TenantAusenteError(
      `"${operacion}" no puede ejecutarse sin organización. ` +
        `Toda consulta de negocio va dentro de conTenant().`,
    );
  }
  return id;
}

/**
 * Ejecuta `fn` FUERA de toda organización, a propósito.
 *
 * ── Por qué existe una puerta de escape, y por qué es tan estrecha ───────────
 *
 * Hay tres cosas que por definición no pertenecen a ningún inquilino: el login
 * (busca la cuenta ANTES de saber su organización), el catálogo de roles y
 * permisos, y el propio listado de organizaciones. Sin una salida explícita,
 * esas tres tendrían que saltarse la extensión por otra vía —un segundo cliente
 * de Prisma, por ejemplo—, y un segundo cliente sin filtro es mucho peor que
 * una función que se puede buscar con grep.
 *
 * El nombre es deliberadamente incómodo y sus usos se cuentan en
 * `tests/tenancy-fail-closed.test.ts`: si aparece uno nuevo, la prueba falla y
 * alguien tiene que justificarlo.
 */
export function sinTenantPorqueEsGlobal<T>(motivo: string, fn: () => Promise<T>): Promise<T> {
  if (!motivo.trim()) {
    throw new Error("sinTenantPorqueEsGlobal exige un motivo escrito");
  }
  // El `await` de dentro, por el mismo motivo que en `conTenant`: una promesa
  // de Prisma devuelta sin esperar se ejecutaría fuera de este contexto.
  return almacen.run({ organizationId: GLOBAL }, async () => await fn());
}

/**
 * Marca interna de "esto no lleva filtro".
 *
 * No es un id de organización válido y no puede serlo: el esquema lo rechazaría
 * como clave foránea. Se elige una cadena imposible de teclear por accidente.
 */
export const GLOBAL = "__inventario::sin-tenant__";

/** ¿El contexto actual es el global explícito? */
export function esGlobal(): boolean {
  return tenantActual() === GLOBAL;
}

/**
 * La organización, para interpolar en una consulta `$queryRaw`.
 *
 * ── Por qué las consultas crudas necesitan esto ──────────────────────────────
 *
 * La extensión de Prisma (`prisma-tenant.ts`) no las ve. Prisma no interpreta
 * el SQL de un `$queryRaw`: lo manda tal cual, así que no hay nada donde
 * inyectar un `where`. Las 13 consultas crudas del proyecto llevan su filtro
 * escrito a mano, y esta función es de dónde sacan el valor.
 *
 * Se llama distinto que `exigirTenant` para que sea rastreable: buscar
 * `orgParaSql` enseña exactamente qué consultas crudas están acotadas, y
 * `tests/tenancy-raw-sql.test.ts` comprueba que no hay ninguna `$queryRaw`
 * sobre una tabla con inquilino que no la use.
 *
 * Va SIEMPRE interpolada con `${}` en una plantilla etiquetada, nunca
 * concatenada: así Prisma la manda como parámetro y no como texto del SQL.
 */
export function orgParaSql(consulta: string): string {
  return exigirTenant(`$queryRaw(${consulta})`);
}

/**
 * Entra en una organización para el resto de la ejecución actual.
 *
 * ── Para qué existe, y por qué no se usa en el servidor ──────────────────────
 *
 * `conTenant` envuelve una función, que es lo correcto cuando hay un ámbito
 * claro —una petición HTTP—. No lo hay en dos sitios:
 *
 *   · un script de línea de comandos, que es un proceso entero dedicado a una
 *     organización;
 *   · una suite de pruebas, donde cada caso es una función distinta y envolver
 *     las 573 a mano no probaría nada que no pruebe hacerlo una vez.
 *
 * `enterWith` fija el contexto sin anidar. Es más cómodo y por eso mismo más
 * peligroso: en un servidor, una petición podría heredar el contexto de otra.
 * En el servidor NO se usa —`requireAuth` llama a `conTenant`— y esa separación
 * es deliberada.
 */
export function entrarEnTenant(organizationId: string): void {
  const id = (organizationId ?? "").trim();
  if (!id) throw new TenantAusenteError("entrarEnTenant recibió un id vacío");
  almacen.enterWith({ organizationId: id });
}

/**
 * Organización de respaldo cuando no hay contexto. SOLO para arneses.
 *
 * ── Por qué existe, y por qué es un riesgo que hay que mirar de frente ───────
 *
 * Una suite de pruebas registra sus hooks (`beforeAll`, `afterAll`) en
 * contextos asíncronos hermanos, no anidados: lo que `enterWith` fija en uno no
 * llega al siguiente. El resultado era que 15 suites de negocio fallaban al
 * preparar o limpiar sus datos, por un motivo que no tiene nada que ver con lo
 * que cada una comprueba.
 *
 * Las alternativas eran peores. Envolver a mano los hooks de 24 archivos deja
 * el arnés dependiendo de que nadie olvide una línea; y un segundo cliente de
 * Prisma sin filtro para las pruebas es exactamente el objeto que este módulo
 * existe para que no exista.
 *
 * ── Lo que este respaldo NO debilita ─────────────────────────────────────────
 *
 * Nada en producción: `fijarTenantPorDefecto` **lanza** si `NODE_ENV` es
 * `production`, y el servidor no la llama en ningún sitio —`requireAuth` usa
 * `conTenant`—. Fuera de las pruebas el valor es `null` y `exigirTenant` sigue
 * fallando cerrado.
 *
 * Y la garantía se sigue comprobando: `tenancy-fail-closed.test.ts` retira este
 * respaldo a propósito y verifica que las consultas se niegan a ejecutarse.
 */
let respaldo: string | null = null;

export function fijarTenantPorDefecto(organizationId: string | null): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "⛔ fijarTenantPorDefecto no existe en producción: el inquilino sale de la sesión.",
    );
  }
  respaldo = organizationId;
}

/** El respaldo vigente, o `null`. Lo lee `exigirTenant` como último recurso. */
export function tenantPorDefecto(): string | null {
  return respaldo;
}
