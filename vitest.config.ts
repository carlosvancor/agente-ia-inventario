import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Los smoke corren aparte (`npm run test:smoke`): dependen de la API
    // levantada y de MotorReglas, así que no deben lastrar el suite de siempre.
    exclude: ["**/node_modules/**", "tests/**/*.smoke.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // El modelo se fija aquí para que los tests no dependan del nombre que
    // cada máquina use en su .env local.
    env: { AI_MODEL: "inventario-local" },
    // Sin paralelismo: todos los tests comparten la misma BD y se pisarían al
    // limpiar tablas entre casos.
    fileParallelism: false,
    maxWorkers: 1,
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});