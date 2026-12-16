import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import { AuthRequest } from "../middlewares/auth.middleware";
import { conTenant } from "../tenancy/contexto";
import { resolverOrganizacion } from "../tenancy/correspondencia";
import { prisma } from "../utils/prisma";
import { herramientaPorNombre } from "../agent/herramientas";

import {
  getProducts,
  getStock,
  getSucursalPorCodigo,
} from "./inventory.controller";
import { getReporteInventario } from "./reportes.controller";
import { listarAlertasController, listarRecomendacionesController } from "./tablero.controller";
import { simularTraslados, simularReposicion } from "./operaciones.controller";
import { listarPendientesController } from "./traslados.controller";
import { listarEjecucionesController } from "./auditoria.controller";

/**
 * La entrada interna del Agente para Plataforma.
 *
 * ── Qué frontera es esta ─────────────────────────────────────────────────────
 *
 * Aquí no hay sesión humana ni token de usuario del Agente: hay una credencial
 * de servicio y la afirmación de que, al otro lado, una persona ya se
 * autenticó. Esa afirmación se cree porque la credencial autentica a quien la
 * hace — el mismo supuesto de carga que Plataforma documentó para su sobre hacia
 * AsistenteIA, y con la misma consecuencia: si la credencial se filtra, quien la
 * tenga puede afirmar cualquier identidad.
 *
 * Lo que NO se cree bajo ninguna circunstancia es el inquilino. El cuerpo trae
 * un identificador EXTERNO; el interno lo resuelve este servidor.
 *
 * ── Por qué reutiliza los controladores y no reescribe nada ──────────────────
 *
 * Cada operación termina invocando el MISMO controlador que atiende la ruta
 * pública equivalente, con una petición sintética. Copiar la lógica aquí
 * duplicaría validación, paginación y minimización, y las dos copias
 * divergirían: la de dentro se actualizaría y la de fuera no, o al revés.
 *
 * El adaptador de petición sintética no es un invento: es el mismo patrón que
 * usan las suites del proyecto para ejercitar un controlador sin Express.
 */

// ── Permisos ─────────────────────────────────────────────────────────────────

export const PERMISOS = [
  "inventario:leer",
  "inventario:simular",
  "inventario:auditar",
] as const;
export type Permiso = (typeof PERMISOS)[number];

// ── El allowlist ─────────────────────────────────────────────────────────────

type Handler = (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => unknown | Promise<unknown>;

interface Operacion {
  permiso: Permiso;
  handler: Handler;
  /** Traduce los argumentos ya validados a la petición que el controlador lee. */
  peticion: (args: Record<string, unknown>) => {
    query?: Record<string, unknown>;
    params?: Record<string, string>;
  };
}

/** Tope de filas de una respuesta interna. El mismo que usa el agente. */
const MAX_FILAS = 20;

/**
 * Las diez operaciones, y ninguna más.
 *
 * ── Por qué un objeto literal y no un registro que se rellena ────────────────
 *
 * Porque un registro con `registrar()` admite una operación nueva en tiempo de
 * ejecución, y lo que decide qué puede pedirse por esta puerta no debe poder
 * cambiar después del arranque. Esta constante se lee de un vistazo y una
 * prueba comprueba que sigue teniendo exactamente estas diez claves.
 *
 * ── Ninguna muta nada ────────────────────────────────────────────────────────
 *
 * Ocho son lecturas. Las dos simulaciones corren la transacción entera y la
 * revierten —`traslados.service.ts` lo hace lanzando `SimulacionCompletada`, de
 * modo que PostgreSQL deshace todo—; lo único que persiste es su fila de
 * auditoría, que es justamente lo que se quiere que quede.
 *
 * `vender`, `ajustar_stock`, `ejecutar_traslado` y `aprobar_traslado` NO están
 * aquí, y por tanto no existen para esta puerta: caen en el 404 del final.
 */
export const OPERACIONES: Readonly<Record<string, Operacion>> = Object.freeze({
  buscar_producto: {
    permiso: "inventario:leer",
    handler: getProducts,
    // El controlador lee `buscar` y `limite`. La herramienta del agente manda
    // `q` y `limit` contra la ruta pública, que NO son los nombres que
    // `getProducts` lee — un defecto previo, ajeno a este bloque y anotado en
    // docs/FC-C2-api-interna.md. Aquí se mapea a los nombres correctos.
    peticion: (a) => ({ query: { buscar: a.texto, limite: MAX_FILAS } }),
  },
  consultar_stock: {
    permiso: "inventario:leer",
    handler: getStock,
    peticion: (a) => ({ params: { sku: String(a.sku) } }),
  },
  consultar_sucursal_por_codigo: {
    permiso: "inventario:leer",
    handler: getSucursalPorCodigo,
    // `codigo` y nada más. El inquilino NO viaja por aquí en ningún caso: lo
    // impone `conTenant` con el `organizationId` que resolvió este servidor, y
    // la extensión de Prisma lo pisa en el `where` aunque alguien lo colara.
    // `validar` ya rechaza cualquier clave extra antes de llegar hasta aquí.
    peticion: (a) => ({ query: { codigo: String(a.codigo) } }),
  },
  consultar_resumen_inventario: {
    permiso: "inventario:leer",
    handler: getReporteInventario,
    peticion: () => ({}),
  },
  consultar_alertas: {
    permiso: "inventario:leer",
    handler: listarAlertasController,
    // `tipos` viaja como ARRAY, sin serializar ni aplanar. `Request["query"]`
    // admite `string[]`, que es justo la forma que Express da a un parámetro
    // repetido, así que el controlador lo recibe tal cual lo validó la
    // herramienta. Serializarlo aquí y volver a partirlo allá serían dos sitios
    // donde el formato puede divergir.
    //
    // `tipo` y `tipos` son mutuamente excluyentes y `validar()` ya rechazó que
    // vinieran juntos, así que aquí nunca llegan los dos con valor.
    peticion: (a) => ({
      query: {
        sucursalId: a.sucursalId,
        tipo: a.tipo,
        tipos: a.tipos,
        soloAbiertas: "true",
        limite: MAX_FILAS,
      },
    }),
  },
  consultar_recomendaciones: {
    permiso: "inventario:leer",
    handler: listarRecomendacionesController,
    peticion: (a) => ({
      query: {
        sucursalId: a.sucursalId,
        tipo: a.tipo,
        soloAbiertas: "true",
        limite: MAX_FILAS,
      },
    }),
  },
  simular_traslados: {
    permiso: "inventario:simular",
    handler: simularTraslados,
    peticion: () => ({}),
  },
  simular_reposicion: {
    permiso: "inventario:simular",
    handler: simularReposicion,
    peticion: () => ({}),
  },
  listar_pendientes_aprobacion: {
    permiso: "inventario:auditar",
    handler: listarPendientesController,
    peticion: () => ({ query: { limite: MAX_FILAS } }),
  },
  consultar_auditoria: {
    permiso: "inventario:auditar",
    handler: listarEjecucionesController,
    peticion: (a) => ({
      query: { modo: a.modo, pageSize: MAX_FILAS },
    }),
  },
});

// ── Validación del cuerpo ────────────────────────────────────────────────────

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Correo con validación estricta y longitud acotada.
 *
 * No pretende decidir si el buzón existe —eso no lo sabe nadie sin mandar un
 * correo—: acota la forma y el tamaño para que no entre por aquí una cadena de
 * diez kilobytes que acabe en una fila de auditoría.
 */
const CORREO = /^[^\s@]{1,64}@[^\s@.]{1,63}(\.[^\s@.]{1,63})+$/;
const MAX_CORREO = 254;

const CLAVES_CUERPO = [
  "proveedor",
  "externalOrgId",
  "actor",
  "permissions",
  "correlationId",
  "argumentos",
] as const;
const CLAVES_ACTOR = ["userId", "email"] as const;

function soloEstas(objeto: Record<string, unknown>, permitidas: readonly string[], donde: string) {
  for (const clave of Object.keys(objeto)) {
    if (!permitidas.includes(clave)) {
      // Rechazar y no ignorar: quien manda `organizationId` y recibe un 200 se
      // queda creyendo que su valor se aplicó. Un 400 que nombra la clave es la
      // única respuesta que no engaña.
      throw new AppError(400, `"${clave}" no se admite en ${donde}`);
    }
  }
}

interface Sobre {
  externalOrgId: string;
  actorExternoId: string;
  actorEmail: string;
  permisos: Permiso[];
  correlationId: string;
  argumentos: Record<string, unknown>;
}

function leerSobre(cuerpo: unknown): Sobre {
  if (!cuerpo || typeof cuerpo !== "object" || Array.isArray(cuerpo)) {
    throw new AppError(400, "cuerpo inválido");
  }
  const b = cuerpo as Record<string, unknown>;
  soloEstas(b, CLAVES_CUERPO, "el cuerpo");

  if (b.proveedor !== "plataforma") {
    throw new AppError(400, '"proveedor" debe ser "plataforma"');
  }
  if (typeof b.externalOrgId !== "string" || !UUID.test(b.externalOrgId)) {
    throw new AppError(400, '"externalOrgId" debe ser un uuid');
  }
  if (typeof b.correlationId !== "string" || !UUID.test(b.correlationId)) {
    throw new AppError(400, '"correlationId" debe ser un uuid');
  }

  if (!b.actor || typeof b.actor !== "object" || Array.isArray(b.actor)) {
    throw new AppError(400, '"actor" es obligatorio');
  }
  const actor = b.actor as Record<string, unknown>;
  soloEstas(actor, CLAVES_ACTOR, '"actor"');
  if (typeof actor.userId !== "string" || !UUID.test(actor.userId)) {
    throw new AppError(400, '"actor.userId" debe ser un uuid');
  }
  // ── El correo es OPCIONAL; el uuid no ──────────────────────────────────────
  //
  // El sobre que AsistenteIA recibe de Plataforma lleva una lista cerrada de cuatro
  // campos —`principalType`, `userId`, `organizationId`, `permissions`— y
  // rechaza cualquier otro. AsistenteIA, por tanto, **no tiene** el correo de quien
  // pregunta, y tampoco puede averiguarlo: leer `platform.users` rompería su
  // barrera de aislamiento.
  //
  // Exigirlo dejaba dos salidas, las dos malas: inventar una dirección, o meter
  // un dato personal en un sobre que deliberadamente no lo lleva.
  //
  // Así que manda el `userId`: es el identificador ESTABLE de la persona —un
  // correo cambia, un uuid no— y ya viajaba. El correo se sigue aceptando
  // cuando quien llama lo tiene, porque un registro legible vale más que uno
  // que hay que cruzar, pero deja de ser condición para responder.
  if (actor.email !== undefined) {
    if (
      typeof actor.email !== "string" ||
      actor.email.length > MAX_CORREO ||
      !CORREO.test(actor.email)
    ) {
      throw new AppError(400, '"actor.email" no es un correo válido');
    }
  }

  if (!Array.isArray(b.permissions)) {
    throw new AppError(400, '"permissions" debe ser un array');
  }
  const permisos: Permiso[] = [];
  for (const p of b.permissions) {
    if (typeof p !== "string" || !(PERMISOS as readonly string[]).includes(p)) {
      // Sin comodines y sin jerarquía: `inventario:*` no existe, y tener
      // `inventario:leer` no concede `inventario:simular`.
      throw new AppError(400, "permiso desconocido o con comodín");
    }
    if (permisos.includes(p as Permiso)) {
      throw new AppError(400, `"permissions" repite "${p}"`);
    }
    permisos.push(p as Permiso);
  }

  const argumentos =
    b.argumentos === undefined
      ? {}
      : b.argumentos && typeof b.argumentos === "object" && !Array.isArray(b.argumentos)
        ? (b.argumentos as Record<string, unknown>)
        : null;
  if (argumentos === null) throw new AppError(400, '"argumentos" debe ser un objeto');

  return {
    externalOrgId: b.externalOrgId,
    actorExternoId: actor.userId,
    // Identidad legible del actor. Cuando quien llama no aporta correo —el caso
    // de AsistenteIA—, se usa un marcador que NOMBRA al actor sin inventar una
    // dirección: `plataforma:<uuid>`.
    //
    // Por qué un marcador y no una columna nula: `AuditoriaEjecucion.actorEmail`
    // es NOT NULL y lleva un CHECK de identidad no vacía, precisamente para que
    // ninguna corrida quede sin responsable. Un marcador derivado del uuid
    // cumple ese contrato y sigue apuntando a una persona concreta; un nulo
    // exigiría relajar la defensa que hace útil la auditoría.
    //
    // Y por qué NO parece un correo: porque no lo es. `usuario@plataforma.local`
    // se leería como una dirección y alguien acabaría escribiéndole.
    actorEmail:
      typeof actor.email === "string"
        ? actor.email
        : `plataforma:${actor.userId}`,
    permisos,
    correlationId: b.correlationId,
    argumentos,
  };
}

// ── Adaptador de petición sintética ──────────────────────────────────────────

/**
 * Invoca un controlador de Express sin Express, y devuelve lo que respondió.
 *
 * El controlador cree estar atendiendo una petición normal. Es lo que permite
 * reutilizarlo entero —validación, paginación y minimización incluidas— sin
 * copiar una línea.
 */
function invocar(
  handler: Handler,
  req: Partial<AuthRequest>,
): Promise<{ status: number; cuerpo: unknown }> {
  return new Promise((resolver, rechazar) => {
    const capturado = { status: 200, cuerpo: null as unknown };
    const res = {
      status(n: number) {
        capturado.status = n;
        return this;
      },
      json(b: unknown) {
        capturado.cuerpo = b;
        resolver(capturado);
        return this;
      },
    } as unknown as Response;

    Promise.resolve(
      handler(req as AuthRequest, res, (e?: unknown) => {
        if (e) rechazar(e);
        else resolver(capturado);
      }),
    ).catch(rechazar);
  });
}

/**
 * Claves que NUNCA salen por esta puerta.
 *
 * ── Por que hace falta recortar la salida ────────────────────────────────────
 *
 * Los controladores publicos devuelven la fila de Prisma tal cual, y esa fila
 * lleva `organizationId`. Hacia un navegador con sesion no es un problema: ya
 * sabe de que organizacion es. Hacia Plataforma si lo es — el id interno del
 * inquilino es justo lo que este diseño se empeña en que el exterior no
 * conozca, porque conocerlo es el primer paso para intentar usarlo.
 *
 * `actorEmail` sale por `consultar_auditoria`, que devuelve las corridas con el
 * correo de quien las lanzo. Es un dato personal que el llamante no necesita:
 * ya sabe a quien pregunto.
 *
 * Se recorta AQUI y no en los controladores para no cambiar el contrato de las
 * rutas publicas, que hoy lo devuelven y tienen consumidores.
 */
const CLAVES_QUE_NO_SALEN = ["organizationId", "actorEmail"];

/** Quita recursivamente las claves prohibidas de lo que se va a devolver. */
function recortarSalida(valor: unknown): unknown {
  if (Array.isArray(valor)) return valor.map(recortarSalida);
  if (valor === null || typeof valor !== "object") return valor;
  const salida: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(valor as Record<string, unknown>)) {
    if (CLAVES_QUE_NO_SALEN.includes(k)) continue;
    salida[k] = recortarSalida(v);
  }
  return salida;
}

// ── Auditoría ────────────────────────────────────────────────────────────────

/**
 * Deja constancia de la consulta.
 *
 * Se llama DENTRO del contexto de la organización, así que la extensión de
 * tenancy le pone el inquilino sola. Registra qué se pidió, quién, con qué
 * resultado y cuánto tardó — nunca los argumentos, nunca el resultado, nunca la
 * credencial.
 *
 * Un fallo al auditar no tumba la respuesta ya calculada, pero sí se hace
 * ruidoso en el log: una auditoría que falla en silencio es una auditoría que
 * nadie sabe que dejó de funcionar.
 */
async function auditar(datos: {
  actorExternoId: string;
  actorEmail: string;
  operacion: string;
  resultado: "OK" | "DENEGADO" | "ERROR";
  codigo: number;
  duracionMs: number;
  correlationId: string;
}): Promise<void> {
  try {
    await prisma.auditoriaConsulta.create({ data: datos });
  } catch (e) {
    console.error(
      `❌ No se pudo auditar la consulta interna (${datos.operacion}, ` +
        `correlationId ${datos.correlationId}):`,
      e instanceof Error ? e.message : e,
    );
  }
}

// ── El controlador ───────────────────────────────────────────────────────────

/**
 * POST /internal/v1/inventario/:operacion
 *
 * El orden de los pasos no es negociable:
 *
 *   1. la credencial de servicio  — la impone el middleware, antes de esto
 *   2. la operación está en el allowlist
 *   3. el cuerpo es exactamente el esperado
 *   4. la correspondencia resuelve                → 404 genérico si no
 *   5. el permiso exacto de la operación          → 403 si no
 *   6. conTenant(...)
 *   7. la operación, y solo ella
 *
 * El 4 va antes del 5 porque sin organización no hay a quién atribuir una
 * denegación; y los dos van después del 2 y el 3 para no resolver nada a partir
 * de un cuerpo que ni siquiera tiene la forma correcta.
 */
export const postOperacionInterna = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const t0 = Date.now();
  let sobre: Sobre | null = null;
  let organizationId: string | null = null;

  try {
    const nombre = String(req.params.operacion ?? "");
    const operacion = Object.prototype.hasOwnProperty.call(OPERACIONES, nombre)
      ? OPERACIONES[nombre]
      : undefined;

    // Una operación fuera de la lista no existe para esta puerta. 404 y no 403:
    // decir "existe pero no puedes" confirmaría que existe.
    if (!operacion) throw new AppError(404, "No encontrado");

    sobre = leerSobre(req.body);

    // La resolución es la única autoridad sobre el inquilino. Devuelve el mismo
    // `null` para inexistente, inactiva, proveedor inválido, uuid malformado y
    // organización interna desactivada.
    organizationId = await resolverOrganizacion("plataforma", sobre.externalOrgId);
    if (organizationId === null) throw new AppError(404, "No encontrado");

    // El permiso se comprueba AQUÍ aunque AsistenteIA ya haya filtrado. Dos
    // fronteras que comprueban lo mismo no son redundancia: son la diferencia
    // entre un fallo de una y una fuga.
    if (!sobre.permisos.includes(operacion.permiso)) {
      throw new AppError(403, "No autorizado");
    }

    // Los argumentos se validan con el validador de la HERRAMIENTA del mismo
    // nombre, que ya existe y ya esta probado. Reescribir esas diez
    // validaciones aqui crearia dos copias que divergirian.
    const herramienta = herramientaPorNombre(nombre);
    if (!herramienta) throw new AppError(404, "No encontrado");
    const validacion = herramienta.validar(sobre.argumentos);
    if ("error" in validacion) throw new AppError(400, validacion.error);

    const { query, params } = operacion.peticion(validacion.valor);

    // Se fija en una constante ya estrechada: dentro del callback, TypeScript no
    // puede saber que la comprobacion de null de arriba sigue valiendo.
    const orgInterna: string = organizationId;

    const salida = await conTenant(orgInterna, async () => {
      const r = await invocar(operacion.handler, {
        query: (query ?? {}) as Request["query"],
        params: (params ?? {}) as Request["params"],
        body: {},
        // La identidad que ven los controladores. `userId` va indefinido a
        // propósito: la persona es de Plataforma y no tiene cuenta aquí, así que
        // la fila de auditoría de una simulación guarda su correo como snapshot
        // y deja el vínculo nulo — que es lo que `resolverActorId` ya hace con
        // una cuenta borrada.
        user: {
          userId: undefined as unknown as number,
          email: sobre!.actorEmail,
          rol: "AGENTE",
          sucursalId: null,
          organizationId: orgInterna,
        },
      });

      await auditar({
        actorExternoId: sobre!.actorExternoId,
        actorEmail: sobre!.actorEmail,
        operacion: nombre,
        resultado: "OK",
        codigo: r.status,
        duracionMs: Date.now() - t0,
        correlationId: sobre!.correlationId,
      });

      return r;
    });

    // Contrato normalizado. Sin `organizationId` interno, sin correo del actor,
    // sin rutas internas y sin configuración.
    res.status(salida.status).json({
      ok: salida.status < 400,
      datos: recortarSalida(salida.cuerpo),
      meta: {
        operacion: nombre,
        correlationId: sobre.correlationId,
        duracionMs: Date.now() - t0,
      },
    });
  } catch (e) {
    const codigo = e instanceof AppError ? e.statusCode : 500;

    // Una denegación de permiso sí se audita: hay organización resuelta y, por
    // tanto, a quién atribuirla.
    //
    // Un 404 por correspondencia NO deja fila, y no es un olvido: sin
    // organización no hay inquilino al que pertenezca esa fila, y escribirla en
    // otro sería inventarse el dueño. Queda en el log del servidor, que es
    // donde un operador puede verlo sin que el cliente se entere de nada.
    if (sobre && organizationId && codigo === 403) {
      await conTenant(organizationId, () =>
        auditar({
          actorExternoId: sobre!.actorExternoId,
          actorEmail: sobre!.actorEmail,
          operacion: String(req.params.operacion ?? ""),
          resultado: "DENEGADO",
          codigo,
          duracionMs: Date.now() - t0,
          correlationId: sobre!.correlationId,
        }),
      );
    } else if (codigo === 404 && sobre) {
      console.warn(
        `⚠️  Consulta interna sin correspondencia · operación ` +
          `${String(req.params.operacion ?? "")} · correlationId ${sobre.correlationId}`,
      );
    }

    next(e);
  }
};

/**
 * Comprueba que el allowlist y el catálogo del agente siguen alineados.
 *
 * Se exporta para que una prueba lo afirme: si alguien añade una herramienta al
 * agente y olvida decidir si entra por esta puerta, la prueba falla en vez de
 * dejar la decisión sin tomar.
 */
export function operacionesSinHerramienta(): string[] {
  return Object.keys(OPERACIONES).filter((n) => herramientaPorNombre(n) === undefined);
}
