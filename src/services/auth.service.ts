import bcrypt from "bcrypt";
import { prisma } from "../utils/prisma";
import { AppError } from "../utils/errors";
import { signToken } from "../utils/auth";
import { sinTenantPorqueEsGlobal } from "../tenancy/contexto";

/**
 * El login es la única consulta de negocio que NO puede llevar organización.
 *
 * Es circular por naturaleza: se busca la cuenta para averiguar a qué
 * organización pertenece, así que no se puede filtrar por algo que aún no se
 * sabe. De ahí la puerta de escape explícita —la misma que usa el catálogo de
 * roles— en vez de un segundo cliente de Prisma sin filtro.
 *
 * A partir de aquí ya no hay excepción: el token sale firmado con la
 * organización y todo lo demás pasa por el filtro.
 */
export const login = async (email: string, password: string) => {
  const usuario = await sinTenantPorqueEsGlobal(
    "el login busca la cuenta ANTES de conocer su organización",
    () =>
      prisma.usuario.findUnique({
        where: { email },
        include: { rol: true, organizacion: true },
      }),
  );
  if (!usuario) throw new AppError(401, "Credenciales inválidas");

  const ok = await bcrypt.compare(password, usuario.passwordHash);
  if (!ok) throw new AppError(401, "Credenciales inválidas");

  // Una organización desactivada no entra. Se responde lo mismo que a unas
  // credenciales malas: decir "tu organización está suspendida" confirma que la
  // cuenta existe a quien solo estaba probando correos.
  if (!usuario.organizacion?.activa) {
    throw new AppError(401, "Credenciales inválidas");
  }

  const token = signToken({
    userId: usuario.id,
    email: usuario.email,
    rol: usuario.rol.nombre,
    sucursalId: usuario.sucursalId,
    organizationId: usuario.organizationId,
  });

  return {
    token,
    usuario: {
      id: usuario.id,
      email: usuario.email,
      nombre: usuario.nombre,
      rol: usuario.rol.nombre,
      sucursalId: usuario.sucursalId,
      organizationId: usuario.organizationId,
      organizacion: usuario.organizacion.nombre,
    },
  };
};

export const getUsuarioById = async (id: number) => {
  const usuario = await prisma.usuario.findUnique({
    where: { id },
    include: { rol: true, sucursal: true },
  });
  if (!usuario) throw new AppError(404, "Usuario no encontrado");
  return {
    id: usuario.id,
    email: usuario.email,
    nombre: usuario.nombre,
    rol: usuario.rol.nombre,
    sucursalId: usuario.sucursalId,
    sucursal: usuario.sucursal?.nombre ?? null,
  };
};
