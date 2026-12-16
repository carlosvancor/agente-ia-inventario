import { defineConfig } from "vitest/config";

/**
 * Config aparte para la suite de smoke.
 *
 * Existe porque `vitest.config.ts` excluye `*.smoke.test.ts` del suite normal,
 * y esa exclusión también gana sobre un filtro pasado por CLI.
 *
 * A diferencia del suite normal, aquí NO se cargan `setupFiles`: los smoke
 * hablan HTTP y no tocan Prisma, así que no deben depender de que exista una
 * base de test.
 */
export default defineConfig({
  test: {
    include: ["tests/**/*.smoke.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    hookTimeout: 30_000,
    // Generoso: cada endpoint ejecuta un flujo en MotorReglas y sondea hasta que
    // termina, así que un caso puede tardar varios segundos.
    testTimeout: 60_000,
  },
});
