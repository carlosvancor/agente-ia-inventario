import bcrypt from "bcrypt";
import { prisma } from "../utils/prisma";
import { AppError } from "../utils/errors";

const BCRYPT_ROUNDS = 10;

export const listUsuarios = async () => {
  const usuarios = await prisma.usuario.findMany({
    orderBy: { creadoEn: "desc" },
    include: { rol: true, sucursal: true },
  });
  return usuarios.map((u) => ({
    id: u.id,
    email: u.email,
    nombre: u.nombre,
    rol: u.rol.nombre,
    sucursal: u.sucursal?.nombre ?? null,
    creadoEn: u.creadoEn,
  }));
};

export const listRoles = async () => {
  return prisma.rol.findMany({
    orderBy: { nombre: "asc" },
    select: { id: true, nombre: true },
  });
};

export interface NuevoUsuario {
  email: string;
  password: string;
  nombre?: string | null;
  rolNombre: string;
  sucursalId?: number | null;
}

export const createUsuario = async (data: NuevoUsuario) => {
  const existe = await prisma.usuario.findUnique({
    where: { email: data.email },
  });
  if (existe) throw new AppError(409, "Ya existe un usuario con ese email");

  const rol = await prisma.rol.findUnique({
    where: { nombre: data.rolNombre },
  });
  if (!rol) throw new AppError(400, `Rol "${data.rolNombre}" no existe`);

  const passwordHash = await bcrypt.hash(data.password, BCRYPT_ROUNDS);

  const usuario = await prisma.usuario.create({
    data: {
      email: data.email,
      passwordHash,
      nombre: data.nombre ?? null,
      rolId: rol.id,
      sucursalId: data.sucursalId ?? null,
    },
    include: { rol: true },
  });

  return {
    id: usuario.id,
    email: usuario.email,
    nombre: usuario.nombre,
    rol: usuario.rol.nombre,
  };
};
