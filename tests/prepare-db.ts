import { execSync } from "node:child_process";
import { resolveTestDatabaseUrl } from "./db-url";

// Crea (si hace falta) la BD de test y le aplica el schema actual.
//
// ── Por qué `migrate deploy` y no `db push` ──────────────────────────────────
//
// Usaba `db push`, con el argumento de que para una base desechable solo importa
// el estado final del schema. Dejó de ser cierto: hay restricciones que Prisma
// no sabe declarar y que viven escritas a mano en el SQL de las migraciones —los
// CHECK de los estados de stock, el INCLUDE de un índice—, y `db push`
// sincroniza desde `schema.prisma`, así que no las crea.
//
// El resultado era el peor posible: pruebas que verifican invariantes de la base
// pasaban en verde contra una base que no los tenía. Con `migrate deploy`, la de
// test es el mismo esquema que la de ensayo y la de demo.
//
// `db push` sí creaba la base cuando faltaba; `migrate deploy` no. Por eso se
// crea antes, ignorando el error de "ya existe" y solo ese.
const url = resolveTestDatabaseUrl();
const nombre = new URL(url).pathname.slice(1);

console.log(`🧪 Preparando BD de test: ${nombre}`);

const urlAdmin = new URL(url);
urlAdmin.pathname = "/postgres";
try {
  execSync(`npx prisma db execute --url "${urlAdmin.toString()}" --stdin`, {
    input: `CREATE DATABASE "${nombre}";`,
    stdio: ["pipe", "pipe", "pipe"],
  });
  console.log("   base creada");
} catch (e) {
  const salida =
    String((e as { stderr?: Buffer }).stderr ?? "") +
    String((e as { stdout?: Buffer }).stdout ?? "");
  if (!/already exists|ya existe/i.test(salida)) throw e;
  console.log("   la base ya existía");
}

execSync("npx prisma migrate deploy", {
  env: { ...process.env, DATABASE_URL: url },
  stdio: "inherit",
});

console.log("✅ BD de test lista");
