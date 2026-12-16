import { PrismaClient } from '@prisma/client';
import { extensionTenant } from '../tenancy/prisma-tenant';

// Singleton: una sola instancia de Prisma en toda la app.
// Evita abrir demasiadas conexiones en desarrollo con hot-reload.
declare global {
  // eslint-disable-next-line no-var
  var __prisma: ReturnType<typeof construir> | undefined;
}

/**
 * Construye el cliente YA EXTENDIDO con el filtro de organización.
 *
 * ── Por qué se exporta el extendido y no el base ─────────────────────────────
 *
 * `prisma` es lo que importan los 13 archivos que tocan la base. Si el cliente
 * sin filtro fuese también alcanzable —exportado, o guardado en una variable—,
 * la protección volvería a depender de que nadie escoja el equivocado, y el
 * modo de fallo sería silencioso: consultas que devuelven los datos de todos
 * los clientes sin que nada avise.
 *
 * Aquí el cliente base no sale de esta función. No existe un `prisma` sin
 * filtro que alguien pueda importar por error.
 */
function construir() {
  const base = new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'warn', 'error'] : ['error'],
  });
  return base.$extends(extensionTenant);
}

export const prisma = global.__prisma ?? construir();

if (process.env.NODE_ENV !== 'production') {
  global.__prisma = prisma;
}

/**
 * El cliente que recibe el callback de `$transaction`.
 *
 * ── Por qué ya no vale `Prisma.TransactionClient` ────────────────────────────
 *
 * Ese tipo describe el cliente SIN extender. Desde que `prisma` lleva la
 * extensión de tenancy, `$transaction` entrega un cliente extendido, que es
 * otro tipo: tiene los mismos modelos pero sus firmas llevan el marcador de la
 * extensión.
 *
 * Importa que se escriba así y no con un `as any`: lo que se pierde con el
 * atajo no es elegancia, es la comprobación de que dentro de la transacción se
 * usa el cliente FILTRADO. Un `any` dejaría pasar también el cliente sin
 * extender, que es precisamente el que no debe circular.
 */
export type ClienteTx = Omit<
  typeof prisma,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

/**
 * Opciones para toda llamada a `prisma.$transaction(fn, TX_OPTS)`.
 *
 * Los valores por defecto de Prisma (maxWait 2 s para adquirir la transacción,
 * timeout 5 s para completarla) se quedan cortos cuando el Postgres está tras
 * el port-forward de Docker Desktop: allí cada round-trip ronda los 10 ms en
 * vez de ~1 ms, y dos transacciones concurrentes agotan el maxWait antes de
 * llegar a la comprobación de conflicto. Subir el margen no cambia la
 * semántica: quien pierde la carrera sigue recibiendo su 409, solo que ahora
 * llega a comprobarlo en vez de morir al arrancar la transacción.
 */
export const TX_OPTS = { maxWait: 10_000, timeout: 15_000 } as const;
