import "dotenv/config";
import { prisma } from "../src/utils/prisma";
import {
  vincularOrganizacion,
  redactarExterno,
  PROVEEDORES,
} from "../src/tenancy/correspondencia";
import { assertLocalDb } from "./db-guard";

/**
 * Vincula una organización de un sistema externo con una de este Agente.
 *
 *   npm run db:vincular-organizacion -- \
 *     --proveedor=plataforma \
 *     --external-org-id=<uuid> \
 *     --organizacion=<id-interno> \
 *     --confirmar-vinculo
 *
 * ── Por qué esto es un comando y no un endpoint ──────────────────────────────
 *
 * Porque decide quién ve los datos de quién. Una ruta HTTP para crear
 * correspondencias sería una vía remota para cambiar el aislamiento entre
 * clientes — el mismo razonamiento que llevó a que no exista endpoint para
 * cambiar los límites operativos: una política que se puede cambiar por la
 * misma vía que se ejecuta no es una política.
 *
 * No hay tampoco comando de borrado ni de listado. Desvincular es un `UPDATE`
 * manual y deliberado sobre `activa`; poder hacerlo de un tecleo lo convertiría
 * en algo que se hace de pasada.
 *
 * ── Qué hace este archivo y qué no ───────────────────────────────────────────
 *
 * Poco: lee argumentos, pregunta al guardián contra qué base puede escribir, y
 * llama al núcleo. Toda la validación y la política de cardinalidad viven en
 * `src/tenancy/correspondencia.ts`, que se puede probar sin entorno.
 *
 * ── El guardián, y qué NO permite ────────────────────────────────────────────
 *
 * `assertLocalDb` es el mismo de los seeds: host local, puerto del piloto, base
 * de la lista permitida —ensayo, copias efímeras y demo— y bandera explícita
 * para escribir sobre la demo. No se relaja para este comando.
 *
 * Consecuencia que conviene conocer: **este CLI rechaza la base de pruebas**,
 * porque `bot_inventario_test` no está en esa lista. Es correcto — el guardián
 * protege escrituras administrativas sobre bases reales— y por eso las pruebas
 * de FC-C1 ejercitan el núcleo directamente en vez de invocar este archivo.
 */

/** Lee `--clave=valor` de los argumentos. */
function arg(nombre: string): string | undefined {
  const prefijo = `--${nombre}=`;
  const encontrado = process.argv.find((a) => a.startsWith(prefijo));
  return encontrado ? encontrado.slice(prefijo.length) : undefined;
}

const BANDERA = "--confirmar-vinculo";

const USO = [
  "",
  "Uso:",
  "  npm run db:vincular-organizacion -- \\",
  "    --proveedor=plataforma \\",
  "    --external-org-id=<uuid> \\",
  "    --organizacion=<id-interno> \\",
  `    ${BANDERA}`,
  "",
  `Proveedores admitidos: ${PROVEEDORES.join(", ")}`,
  "",
].join("\n");

async function main() {
  // El guardián va ANTES de abrir una conexión. Si rechaza, nombra el host, el
  // puerto o la base —datos de configuración— y nunca la credencial.
  const base = assertLocalDb(process.env.DATABASE_URL, process.argv);

  const proveedor = arg("proveedor");
  const externalOrgId = arg("external-org-id");
  const organizationId = arg("organizacion");
  const confirmado = process.argv.includes(BANDERA);

  if (!proveedor || !externalOrgId || !organizationId) {
    console.error("⛔ Faltan argumentos obligatorios.");
    console.error(USO);
    process.exitCode = 1;
    return;
  }

  const r = await vincularOrganizacion({
    proveedor,
    externalOrgId,
    organizationId,
    confirmado,
  });

  // Salida saneada: proveedor, identificador externo recortado, organización
  // interna y resultado. Ni la URL de la base, ni el uuid entero, ni un solo
  // dato de inventario.
  console.log(`base:        ${base}`);
  console.log(`proveedor:   ${proveedor}`);
  console.log(`externo:     ${redactarExterno(externalOrgId)}`);
  console.log(`organización: ${organizationId}`);
  console.log(`resultado:   ${r.resultado}`);
  if (r.motivo) console.log(`motivo:      ${r.motivo}`);

  if (r.resultado === "rechazado") process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
