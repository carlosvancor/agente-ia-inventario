import jwt from "jsonwebtoken";

const IS_PROD = process.env.NODE_ENV === "production";

// Enforcement global de auth. Si AUTH_ENFORCED está definido, se respeta; si no,
// el default es TRUE en producción (todo protegido) y FALSE en desarrollo/demo.
export const AUTH_ENFORCED = process.env.AUTH_ENFORCED
  ? process.env.AUTH_ENFORCED === "true"
  : IS_PROD;

// Fail-fast: en producción NUNCA se firma con un secreto por defecto. Si falta
// JWT_SECRET, el servidor no arranca (evita tokens forjables con clave pública).
if (IS_PROD && !process.env.JWT_SECRET) {
  console.error(
    "❌ JWT_SECRET es obligatorio en producción. Configúralo en el entorno. El servidor no arrancará.",
  );
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-solo-desarrollo";
const JWT_EXPIRES = "8h";

export interface JwtPayload {
  userId: number;
  email: string;
  rol: string;
  sucursalId: number | null;
  /**
   * La organización a la que pertenece la cuenta.
   *
   * ── Por qué va firmada en el token ───────────────────────────────────────
   *
   * Porque es la única forma de que el cliente no la elija. Si viajara en una
   * cabecera o en el cuerpo, cambiar de organización sería editar una cadena —y
   * el aislamiento entre clientes valdría exactamente lo que vale confiar en el
   * navegador.
   *
   * Va en el token y no se reconsulta en cada petición, igual que el rol. La
   * consecuencia es la misma y conviene asumirla: mover una cuenta de
   * organización no surte efecto hasta que su token caduca, ocho horas como
   * mucho.
   *
   * Es opcional en el TIPO, no en el comportamiento: los tokens emitidos antes
   * de FC-B no la traen, y `requireAuth` los rechaza en vez de suponerles una.
   * Declararla obligatoria aquí solo escondería esos tokens tras un `as`.
   */
  organizationId?: string;
}

export const signToken = (payload: JwtPayload): string =>
  jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES });

export const verifyToken = (token: string): JwtPayload =>
  jwt.verify(token, JWT_SECRET) as JwtPayload;
