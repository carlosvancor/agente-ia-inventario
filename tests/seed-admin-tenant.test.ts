import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLES, ORG_DEMO } from "../src/seed_admin";

/**
 * El seed del administrador, tenant-safe.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * QUÉ ESTABA ROTO
 * ════════════════════════════════════════════════════════════════════════════
 *
 * `seed_admin.ts` usaba `new PrismaClient()`: el cliente crudo, sin la
 * extensión de tenancy. La extensión es la que rellena `organizationId` en cada
 * `create`, así que el INSERT salía con el valor por defecto —cadena vacía— y
 * la clave foránea lo rechazaba. El usuario administrador nunca se creaba.
 *
 * El síntoma era un login que rechazaba credenciales correctas, porque
 * `login()` devuelve el mismo 401 para "no existe", "contraseña mala" y
 * "organización inactiva". Desde fuera era indistinguible de un problema de
 * contraseña, y ahí se perdió el tiempo.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * POR QUÉ ESTA SUITE NO TOCA LA BASE
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Lo que cambió es CÓMO se escribe, no qué se escribe: qué cliente se usa, en
 * qué contexto, y qué comprobación va antes del INSERT. Eso se afirma leyendo
 * el módulo, y se afirma con precisión.
 *
 * Una prueba contra la base tendría que vaciar `Usuario` y `Rol` para ser
 * determinista —es lo que hace `roles-seed.test.ts`—, y el valor de este
 * arreglo está precisamente en la cuenta que vive en la base de demo. La
 * idempotencia y el aislamiento se demuestran ejecutando el seed dos veces y
 * contando filas, no borrándolas.
 *
 * SIN BASE DE DATOS, SIN RED.
 */

const FUENTE = readFileSync(join(__dirname, "..", "src", "seed_admin.ts"), "utf8");

/** El fuente sin comentarios: así una palabra citada en una nota no cuenta. */
const CODIGO = FUENTE.replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"))
  .join("\n");

describe("el seed no usa un cliente Prisma crudo", () => {
  it("NO instancia PrismaClient", () => {
    // Éste era el defecto exacto. Un cliente crudo no pasa por la extensión y
    // no puede rellenar `organizationId`.
    expect(CODIGO).not.toContain("new PrismaClient");
    expect(CODIGO).not.toContain('from "@prisma/client"');
  });

  it("usa el cliente extendido del proyecto", () => {
    expect(CODIGO).toContain('from "./utils/prisma"');
  });

  it("CONTROL POSITIVO: el fuente sí menciona el cliente que usa", () => {
    // Si el filtro de comentarios hubiera vaciado el texto, las dos pruebas de
    // arriba pasarían sin medir nada.
    expect(CODIGO.length).toBeGreaterThan(500);
    expect(CODIGO).toContain("prisma.usuario.upsert");
  });
});

describe("el patrón tenant-safe", () => {
  it("importa las dos piezas del contexto", () => {
    expect(CODIGO).toContain("conTenant");
    expect(CODIGO).toContain("sinTenantPorqueEsGlobal");
    expect(CODIGO).toContain('from "./tenancy/contexto"');
  });

  it("el usuario se crea DENTRO de conTenant", () => {
    const iContexto = CODIGO.indexOf("conTenant(ORG_DEMO");
    const iUsuario = CODIGO.indexOf("prisma.usuario.upsert");
    expect(iContexto).toBeGreaterThan(0);
    expect(iUsuario).toBeGreaterThan(iContexto);
  });

  it("el upsert del usuario NO menciona organizationId: lo pone la extensión", () => {
    const i = CODIGO.indexOf("prisma.usuario.upsert");
    const bloque = CODIGO.slice(i, i + 400);
    expect(bloque).not.toContain("organizationId");
  });

  it("roles y organización van por la vía global, que es la única", () => {
    const iGlobal = CODIGO.indexOf("sinTenantPorqueEsGlobal");
    const iRol = CODIGO.indexOf("prisma.rol.upsert");
    const iOrg = CODIGO.indexOf("prisma.organizacion.findUnique");
    expect(iGlobal).toBeGreaterThan(0);
    expect(iRol).toBeGreaterThan(iGlobal);
    expect(iOrg).toBeGreaterThan(iGlobal);
  });

  it("la organización de destino es la de la demo", () => {
    expect(ORG_DEMO).toBe("org-piloto");
  });
});

describe("la organización", () => {
  it("se localiza y solo se crea si falta", () => {
    expect(CODIGO).toContain("prisma.organizacion.findUnique");
    expect(CODIGO).toContain("if (!org)");
    // Sin `upsert` con update: no reescribe el nombre de una organización que
    // ya exista. Esta cuenta no es dueña de ese dato.
    expect(CODIGO).not.toContain("prisma.organizacion.upsert");
  });

  it("solo reactiva la de la demo, y solo si estaba inactiva", () => {
    const i = CODIGO.indexOf("prisma.organizacion.update");
    expect(i).toBeGreaterThan(0);
    const bloque = CODIGO.slice(i, i + 160);
    expect(bloque).toContain("ORG_DEMO");
    expect(bloque).toContain("activa: true");
    // La guarda que lo precede.
    expect(CODIGO).toContain("else if (!org.activa)");
  });

  it("NO toca org-alpha ni org-beta", () => {
    expect(FUENTE).not.toContain("org-alpha");
    expect(FUENTE).not.toContain("org-beta");
    // Ninguna escritura sobre organizaciones en plural.
    expect(CODIGO).not.toContain("organizacion.updateMany");
    expect(CODIGO).not.toContain("organizacion.deleteMany");
  });
});

describe("los roles", () => {
  it("son los cuatro que el middleware reconoce", () => {
    expect([...ROLES].sort()).toEqual(["ADMIN", "AGENTE", "COMPRAS", "VENDEDOR"]);
  });

  it("se crean con upsert por nombre: ni duplicados ni filas recreadas", () => {
    expect(CODIGO).toContain("prisma.rol.upsert({ where: { nombre }, update: {}, create: { nombre } })");
  });

  it("son globales, no por organización: el esquema no lleva organizationId en Rol", () => {
    const schema = readFileSync(join(__dirname, "..", "prisma", "schema.prisma"), "utf8");
    const i = schema.indexOf("model Rol {");
    const bloque = schema.slice(i, schema.indexOf("}", i));
    expect(bloque).toContain("nombre   String          @unique");
    expect(bloque).not.toContain("organizationId");
  });

  it("no se crea ninguna cuenta con rol AGENTE", () => {
    // Una credencial permanente para el agente es una decisión aparte.
    const i = CODIGO.indexOf("prisma.usuario.upsert");
    expect(CODIGO.slice(i, i + 400)).not.toContain("AGENTE");
  });
});

describe("el conflicto entre organizaciones", () => {
  it("se comprueba ANTES de escribir el usuario", () => {
    const iBusca = CODIGO.indexOf("prisma.usuario.findUnique");
    const iEscribe = CODIGO.indexOf("prisma.usuario.upsert");
    expect(iBusca).toBeGreaterThan(0);
    expect(iBusca).toBeLessThan(iEscribe);
  });

  it("se detiene y NO reasigna", () => {
    expect(CODIGO).toContain("existente.organizationId !== ORG_DEMO");
    const i = CODIGO.indexOf("existente.organizationId !== ORG_DEMO");
    const bloque = CODIGO.slice(i, i + 500);
    expect(bloque).toContain("throw new Error");
    // Ni un update del organizationId de esa cuenta.
    expect(bloque).not.toContain("update");
  });

  it("el mensaje de conflicto no imprime el correo", () => {
    const i = CODIGO.indexOf("ya pertenece a la organización");
    expect(i).toBeGreaterThan(0);
    const bloque = CODIGO.slice(i - 100, i + 400);
    expect(bloque).not.toContain("${email}");
  });
});

describe("secretos", () => {
  it("la contraseña NUNCA se imprime", () => {
    for (const log of CODIGO.split("\n").filter((l) => l.includes("console.log"))) {
      expect(log, `este log imprime la contraseña: ${log.trim()}`).not.toContain("${password}");
      expect(log).not.toContain("passwordHash");
      expect(log).not.toContain("${hash}");
    }
  });

  it("el hash tampoco, ni se devuelve", () => {
    expect(CODIGO).not.toContain("console.log(passwordHash");
    expect(CODIGO).not.toContain("return passwordHash");
  });

  it("CONTROL POSITIVO: sí hay logs que revisar", () => {
    const logs = CODIGO.split("\n").filter((l) => l.includes("console.log"));
    expect(logs.length).toBeGreaterThanOrEqual(3);
  });

  it("sigue habiendo hash con bcrypt antes de guardar", () => {
    expect(CODIGO).toContain("bcrypt.hash(password, 10)");
  });
});

describe("aislamiento: el seed no toca datos de negocio", () => {
  it("no escribe inventario, ventas, compras, alertas ni recomendaciones", () => {
    for (const modelo of [
      "producto",
      "inventario",
      "venta",
      "ordenCompra",
      "detalleCompra",
      "movimientoInventario",
      "alerta",
      "recomendacion",
      "cliente",
      "proveedor",
      "sucursal",
      "traslado",
    ]) {
      expect(CODIGO, `el seed toca ${modelo}`).not.toContain(`prisma.${modelo}.`);
    }
  });

  it("no borra, no trunca y no resetea", () => {
    for (const destructivo of [
      "deleteMany",
      "delete(",
      "$executeRaw",
      "$queryRaw",
      "TRUNCATE",
      "DROP",
      "migrate reset",
    ]) {
      expect(CODIGO, `el seed usa ${destructivo}`).not.toContain(destructivo);
    }
  });

  it("solo escribe tres cosas: rol, organización y un usuario", () => {
    const escrituras = (CODIGO.match(/prisma\.\w+\.(upsert|create|update)\b/g) || []).sort();
    expect(escrituras).toEqual([
      "prisma.organizacion.create",
      "prisma.organizacion.update",
      "prisma.rol.upsert",
      "prisma.usuario.upsert",
    ]);
  });
});

describe("idempotencia por construcción", () => {
  it("los tres caminos de escritura son upsert o están guardados", () => {
    // Rol y usuario: upsert por clave única, así que repetir no duplica.
    expect(CODIGO).toContain("prisma.rol.upsert");
    expect(CODIGO).toContain("prisma.usuario.upsert");
    // Organización: el único `create` va detrás de un `if (!org)`.
    const iGuarda = CODIGO.indexOf("if (!org)");
    const iCrea = CODIGO.indexOf("prisma.organizacion.create");
    expect(iGuarda).toBeGreaterThan(0);
    expect(iGuarda).toBeLessThan(iCrea);
  });

  it("el upsert del usuario reutiliza la fila, no la recrea", () => {
    const i = CODIGO.indexOf("prisma.usuario.upsert");
    const bloque = CODIGO.slice(i, i + 400);
    expect(bloque).toContain("where: { email }");
    expect(bloque).toContain("update:");
    expect(bloque).toContain("create:");
  });
});

describe("lo que no se inventó", () => {
  it("no se asigna sucursal: null significa todas las sedes", () => {
    const i = CODIGO.indexOf("prisma.usuario.upsert");
    expect(CODIGO.slice(i, i + 400)).not.toContain("sucursalId");
  });

  it("no se simula un campo `activo` que el esquema no tiene", () => {
    const schema = readFileSync(join(__dirname, "..", "prisma", "schema.prisma"), "utf8");
    const i = schema.indexOf("model Usuario {");
    expect(schema.slice(i, schema.indexOf("}", i))).not.toContain("activo");
    expect(CODIGO).not.toContain("activo: true");
  });
});

describe("lo que no se rompió", () => {
  it("ROLES sigue exportado, para su prueba", () => {
    expect(ROLES).toBeDefined();
    expect(ROLES.length).toBe(4);
  });

  it("importar el módulo no siembra nada: la guarda sigue", () => {
    expect(CODIGO).toContain("require.main === module");
    const i = CODIGO.indexOf("require.main === module");
    expect(CODIGO.slice(i)).toContain("main()");
  });

  it("el email y la contraseña siguen siendo configurables por entorno", () => {
    expect(CODIGO).toContain("process.env.ADMIN_EMAIL");
    expect(CODIGO).toContain("process.env.ADMIN_PASSWORD");
  });

  it("el correo se normaliza igual que en el login", () => {
    // `postLogin` hace trim().toLowerCase(); si el seed guardara mayúsculas, la
    // cuenta existiría y el login no la encontraría.
    expect(CODIGO).toContain(".toLowerCase()");
  });
});
