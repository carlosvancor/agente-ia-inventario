import { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/errors';

export { AppError } from '../utils/errors';

export const errorHandler = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({ error: err.message });
  }

  // ── Falta de organización: 401, no 500 ────────────────────────────────────
  //
  // La extensión de tenancy lanza cuando una consulta corre fuera de todo
  // contexto. Es un fallo de programación, sí, pero traducirlo a 500 lo
  // convierte en "el servidor se rompió" cuando la verdad es "esta petición no
  // tenía a quién atribuirse". Un 401 dice lo correcto al cliente y deja el
  // rastro en el log para quien tenga que arreglarlo.
  //
  // El mensaje que sale NO es el de la excepción: ése nombra el modelo y la
  // operación, que es información de la forma interna del sistema.
  if (err.name === 'TenantAusenteError') {
    console.error('❌ Consulta sin organización:', err.message);
    return res
      .status(401)
      .json({ error: 'Sesión sin organización: vuelve a iniciar sesión' });
  }

  console.error('❌ Error inesperado:', err);
  return res.status(500).json({ error: 'Error interno del servidor' });
};
