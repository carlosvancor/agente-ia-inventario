import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/errors";
import { verifyToken, JwtPayload } from "../utils/auth";
import { conTenant } from "../tenancy/contexto";

export interface AuthRequest extends Request {
  user?: JwtPayload;
}

const extractUser = (req: AuthRequest): JwtPayload | null => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    return verifyToken(header.slice(7));
  } catch {
    return null;
  }
};

/**
 * Exige un token válido y con organización (rutas de administración/sensibles).
 *
 * ── Por qué un token sin organización se rechaza ─────────────────────────────
 *
 * Desde FC-B, `organizationId` decide qué filas ve cada petición. Un token que
 * no la trae —los emitidos antes de este bloque— no puede atenderse: la única
 * alternativa sería suponerle una organización, y suponer el inquilino es
 * exactamente la clase de decisión que produce fugas entre clientes.
 *
 * Se responde 401 y no 403 a propósito: la credencial es inservible, no
 * insuficiente. La acción correcta de quien la recibe es volver a entrar, y un
 * 401 es lo que los clientes ya tratan así.
 *
 * ── Y por qué abre aquí el contexto de organización ──────────────────────────
 *
 * Podría ser un middleware aparte montado detrás de éste. No lo es, y el motivo
 * es el mismo que llevó la autenticación dentro de la fábrica del router v1 en
 * FC-A1: dos piezas que SIEMPRE van juntas, separadas, son dos piezas que algún
 * día irán una sin la otra.
 *
 * Y el orden en que fallarían importa. Un `requireAuth` sin contexto de
 * organización no da 500 ni 403: las consultas de esa ruta correrían fuera de
 * todo inquilino. Aquí eso lanza `TenantAusenteError` —falla cerrado— pero
 * depender de esa última red para algo que se puede garantizar por
 * construcción sería dejar la garantía en el sitio equivocado.
 *
 * Autenticado implica, siempre, acotado a su organización.
 */
export const requireAuth = (
  req: AuthRequest,
  _res: Response,
  next: NextFunction,
) => {
  const user = extractUser(req);
  if (!user) return next(new AppError(401, "No autenticado"));
  const org = user.organizationId ? String(user.organizationId).trim() : "";
  if (!org) {
    return next(
      new AppError(401, "Sesión sin organización: vuelve a iniciar sesión"),
    );
  }
  req.user = user;
  // `AsyncLocalStorage.run` propaga el contexto a todo lo que arranque dentro,
  // incluidos los `await` del controlador y de los servicios. Envolver `next()`
  // mete la cadena entera dentro sin que ninguna pieza tenga que enterarse.
  conTenant(org, async () => next()).catch(next);
};

/**
 * Los roles que el sistema conoce.
 *
 * ── Por qué es un tipo y no `string` ─────────────────────────────────────────
 *
 * `requireRole("AGNETE")` con un `string` compila sin queja y deniega el acceso
 * a todo el mundo en silencio: la ruta queda cerrada para siempre y nadie se
 * entera hasta que alguien la reclama. Con el union, ese error no llega ni a
 * ejecutarse.
 *
 * No sustituye a la tabla `Rol` —que es donde se asignan los roles a las
 * cuentas—, sino que impide escribir aquí un nombre que allí no existe.
 */
export type RolConocido = "ADMIN" | "AGENTE" | "COMPRAS" | "VENDEDOR";

// Exige uno de los roles indicados. Usar después de requireAuth.
export const requireRole =
  (...roles: RolConocido[]) =>
  (req: AuthRequest, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError(401, "No autenticado"));
    // El rol del token es texto libre: lo firmó `signToken` con lo que hubiera
    // en la cuenta, y no se comprueba contra la tabla `Rol`. La pregunta que
    // interesa es exactamente "¿este texto está entre los permitidos?", así que
    // la comparación se hace como cadenas, a propósito.
    //
    // La consecuencia hay que asumirla: un token con un rol que ya no existe en
    // la tabla sigue valiendo hasta que caduca. Es el precio de no consultar la
    // base en cada petición, y por eso los tokens duran ocho horas.
    if (!(roles as readonly string[]).includes(req.user.rol)) {
      return next(new AppError(403, "No autorizado"));
    }
    next();
  };

/*
 * ── `enforceIfEnabled` ya no existe ──────────────────────────────────────────
 *
 * Adjuntaba el usuario si había token y solo bloqueaba con `AUTH_ENFORCED=true`,
 * que por defecto es false fuera de producción. Lo usaban las rutas de
 * inventario, clientes, compras, proveedores y reportes; todas han pasado a
 * `requireAuth`.
 *
 * No se retira por gusto de endurecer, sino porque **con tenancy no puede
 * existir una petición anónima**. Desde FC-B, qué filas devuelve una consulta
 * lo decide el `organizationId` del token. Una petición sin sesión no tiene
 * organización, así que no hay respuesta correcta que darle: o se le inventa un
 * inquilino —y eso es la fuga— o se le devuelven todas las filas de todos los
 * clientes, que es la misma fuga escrita de otra forma.
 *
 * Efecto colateral buscado: `POST /api/vender` y `PATCH /api/stock/ajustar`
 * dejan de estar abiertas en la demo. Era el riesgo 2 que FC-A1 dejó pendiente
 * por depender del dashboard; aquí se cierra porque la tenancy no dejaba
 * alternativa, y el dashboard se adapta en el mismo cambio.
 *
 * `AUTH_ENFORCED` queda sin efecto sobre el enrutado. No se borra la variable
 * en este bloque para no tocar `.env`.
 */
