import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { sinTenantPorqueEsGlobal, conTenant } from "../src/tenancy/contexto";
import {
  resolverOrganizacion,
  vincularOrganizacion,
  normalizarExterno,
  esProveedor,
  redactarExterno,
  PROVEEDORES,
} from "../src/tenancy/correspondencia";

/**
 * La correspondencia entre organizaciones externas e internas.
 *
 * ── Qué se está protegiendo aquí ─────────────────────────────────────────────
 *
 * Esta es la pieza que decide, para cada petición que venga de Plataforma, qué
 * inquilino del Agente responde. Un error aquí no produce un fallo visible:
 * produce que un cliente vea los datos de otro. Por eso las pruebas insisten
 * tanto en lo que NO debe pasar.
 *
 * ── Identificadores ficticios ────────────────────────────────────────────────
 *
 * Ninguno de los uuid de este archivo corresponde a una organización real de
 * Plataforma. FC-C1 no crea ni una sola correspondencia real; todo vive en
 * `bot_inventario_test` y se borra al terminar.
 */

const ORG_UNO = "org-corresp-uno";
const ORG_DOS = "org-corresp-dos";
const ORG_SIN_VINCULO = "org-corresp-libre";
const ORG_INACTIVA = "org-corresp-inactiva";

/** uuid v4 ficticios, con la forma canónica que exige `plataforma`. */
const EXT_UNO = "11111111-1111-4111-8111-111111111111";
const EXT_DOS = "22222222-2222-4222-9222-222222222222";
const EXT_HUERFANO = "33333333-3333-4333-a333-333333333333";
const EXT_INACTIVO = "44444444-4444-4444-b444-444444444444";

const TODAS = [ORG_UNO, ORG_DOS, ORG_SIN_VINCULO, ORG_INACTIVA];

async function limpiar() {
  await prisma.organizacionExterna.deleteMany({
    where: { organizationId: { in: TODAS } },
  });
  await sinTenantPorqueEsGlobal("retirar las organizaciones de la prueba", () =>
    prisma.organizacion.deleteMany({ where: { id: { in: TODAS } } }),
  );
}

beforeAll(async () => {
  await limpiar();
  await sinTenantPorqueEsGlobal("crear las organizaciones de la prueba", async () => {
    for (const id of TODAS) {
      await prisma.organizacion.create({
        data: { id, nombre: `Ficticia ${id}`, activa: id !== ORG_INACTIVA },
      });
    }
  });
});

afterAll(limpiar);

beforeEach(async () => {
  await prisma.organizacionExterna.deleteMany({
    where: { organizationId: { in: TODAS } },
  });
});

const vincular = (externalOrgId: string, organizationId: string) =>
  vincularOrganizacion({
    proveedor: "plataforma",
    externalOrgId,
    organizationId,
    confirmado: true,
  });

// ── Validación de entrada ────────────────────────────────────────────────────

describe("la lista de proveedores es cerrada", () => {
  it("solo admite plataforma", () => {
    expect([...PROVEEDORES]).toEqual(["plataforma"]);
  });

  for (const malo of ["Plataforma", "plataforma ", "otro", "", null, 7, {}]) {
    it(`rechaza el proveedor ${JSON.stringify(malo)}`, () => {
      expect(esProveedor(malo)).toBe(false);
    });
  }
});

describe("el identificador externo se valida y se normaliza", () => {
  it("acepta un uuid canónico", () => {
    expect(normalizarExterno("plataforma", EXT_UNO)).toBe(EXT_UNO);
  });

  it("normaliza las mayúsculas: son el mismo uuid escrito distinto", () => {
    expect(normalizarExterno("plataforma", EXT_UNO.toUpperCase())).toBe(EXT_UNO);
  });

  it("normalizar NO funde dos uuid distintos", () => {
    // La preocupación legítima al normalizar es crear colisiones. No las crea:
    // dos uuid que difieren siguen difiriendo en minúsculas.
    expect(normalizarExterno("plataforma", EXT_UNO)).not.toBe(
      normalizarExterno("plataforma", EXT_DOS),
    );
  });

  for (const malo of [
    "",
    "   ",
    "no-es-un-uuid",
    "11111111111141118111111111111111",
    "11111111-1111-4111-8111-11111111111",
    "11111111-1111-0111-8111-111111111111",
    "11111111-1111-4111-c111-111111111111",
    null,
    undefined,
    42,
    {},
    [],
  ]) {
    it(`rechaza ${JSON.stringify(malo)}`, () => {
      expect(normalizarExterno("plataforma", malo)).toBeNull();
    });
  }
});

// ── Resolución ───────────────────────────────────────────────────────────────

describe("resolver devuelve el id interno, y solo eso", () => {
  it("una correspondencia activa devuelve exactamente el organizationId", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).toBe(ORG_UNO);
  });

  it("devuelve una cadena, no la fila", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    const r = await resolverOrganizacion("plataforma", EXT_UNO);
    // Si algún día devolviera el objeto, `activa`, `creadaEn` y `proveedor`
    // saldrían con él. Aquí no hay dónde esconderlos.
    expect(typeof r).toBe("string");
  });

  it("resuelve igual si el uuid llega en mayúsculas", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    expect(await resolverOrganizacion("plataforma", EXT_UNO.toUpperCase())).toBe(ORG_UNO);
  });
});

describe("todo lo demás devuelve null, y el mismo null", () => {
  it("correspondencia inexistente", async () => {
    expect(await resolverOrganizacion("plataforma", EXT_HUERFANO)).toBeNull();
  });

  it("correspondencia desactivada", async () => {
    await vincular(EXT_INACTIVO, ORG_DOS);
    await prisma.organizacionExterna.update({
      where: { proveedor_externalId: { proveedor: "plataforma", externalId: EXT_INACTIVO } },
      data: { activa: false },
    });
    expect(await resolverOrganizacion("plataforma", EXT_INACTIVO)).toBeNull();
  });

  it("organización interna desactivada", async () => {
    // Sin esta comprobación, desactivar una organización no cortaría el acceso
    // desde fuera: la correspondencia seguiría resolviendo.
    await vincular(EXT_DOS, ORG_INACTIVA);
    expect(await resolverOrganizacion("plataforma", EXT_DOS)).toBeNull();
  });

  it("proveedor no admitido", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    expect(await resolverOrganizacion("otro-sistema", EXT_UNO)).toBeNull();
  });

  it("identificador malformado", async () => {
    expect(await resolverOrganizacion("plataforma", "no-es-un-uuid")).toBeNull();
  });

  it("los cinco casos son indistinguibles entre sí", async () => {
    // Es lo que permitirá al futuro endpoint responder un 404 genérico sin
    // revelar si la organización existe en Plataforma, en el Agente, o en
    // ninguno de los dos.
    const resultados = await Promise.all([
      resolverOrganizacion("plataforma", EXT_HUERFANO),
      resolverOrganizacion("otro-sistema", EXT_UNO),
      resolverOrganizacion("plataforma", "malformado"),
      resolverOrganizacion("plataforma", ""),
      resolverOrganizacion(null, null),
    ]);
    expect(resultados).toEqual([null, null, null, null, null]);
  });
});

describe("no hay forma de pasarle un organizationId interno", () => {
  it("un id interno en el sitio del externo no resuelve", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    // Alguien podría intentar "adivinar" pasando directamente el id interno.
    expect(await resolverOrganizacion("plataforma", ORG_UNO)).toBeNull();
  });

  it("la función acepta exactamente dos argumentos", () => {
    expect(resolverOrganizacion.length).toBe(2);
  });
});

// ── Alta administrativa ──────────────────────────────────────────────────────

describe("vincular exige confirmación explícita", () => {
  it("sin confirmar, rechaza y no escribe", async () => {
    const r = await vincularOrganizacion({
      proveedor: "plataforma",
      externalOrgId: EXT_UNO,
      organizationId: ORG_UNO,
      confirmado: false,
    });
    expect(r.resultado).toBe("rechazado");
    expect(await prisma.organizacionExterna.count({ where: { externalId: EXT_UNO } })).toBe(0);
  });
});

describe("vincular valida antes de escribir", () => {
  const casos: [string, Parameters<typeof vincularOrganizacion>[0]][] = [
    ["proveedor no admitido", { proveedor: "otro", externalOrgId: EXT_UNO, organizationId: ORG_UNO, confirmado: true }],
    ["uuid inválido", { proveedor: "plataforma", externalOrgId: "abc", organizationId: ORG_UNO, confirmado: true }],
    ["sin organización", { proveedor: "plataforma", externalOrgId: EXT_UNO, organizationId: "  ", confirmado: true }],
    ["organización inexistente", { proveedor: "plataforma", externalOrgId: EXT_UNO, organizationId: "no-existe", confirmado: true }],
  ];
  for (const [nombre, entrada] of casos) {
    it(`rechaza: ${nombre}`, async () => {
      const r = await vincularOrganizacion(entrada);
      expect(r.resultado).toBe("rechazado");
      expect(r.motivo).toBeTruthy();
      expect(await prisma.organizacionExterna.count()).toBe(0);
    });
  }
});

describe("vincular es idempotente", () => {
  it("la primera vez crea una sola fila", async () => {
    expect((await vincular(EXT_UNO, ORG_UNO)).resultado).toBe("creado");
    expect(await prisma.organizacionExterna.count({ where: { externalId: EXT_UNO } })).toBe(1);
  });

  it("repetir la misma pareja no duplica", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    expect((await vincular(EXT_UNO, ORG_UNO)).resultado).toBe("ya_existente");
    expect(await prisma.organizacionExterna.count({ where: { externalId: EXT_UNO } })).toBe(1);
  });

  it("una pareja desactivada se reactiva", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    await prisma.organizacionExterna.update({
      where: { proveedor_externalId: { proveedor: "plataforma", externalId: EXT_UNO } },
      data: { activa: false },
    });
    expect((await vincular(EXT_UNO, ORG_UNO)).resultado).toBe("reactivado");
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).toBe(ORG_UNO);
  });
});

describe("la cardinalidad es 1:1 en las dos direcciones", () => {
  it("reasignar un externo a otra interna se rechaza", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    const r = await vincular(EXT_UNO, ORG_DOS);
    expect(r.resultado).toBe("rechazado");
    // Y sobre todo: el vínculo anterior sigue en pie.
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).toBe(ORG_UNO);
  });

  it("dos externos sobre la misma interna se rechaza", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    const r = await vincular(EXT_DOS, ORG_UNO);
    expect(r.resultado).toBe("rechazado");
    expect(await resolverOrganizacion("plataforma", EXT_DOS)).toBeNull();
  });

  it("y la base lo impide aunque alguien saltara la comprobación", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    // Escribiendo por debajo del núcleo: es la restricción del esquema la que
    // tiene que negarse, no una comprobación de aplicación que se puede olvidar.
    await expect(
      prisma.organizacionExterna.create({
        data: { proveedor: "plataforma", externalId: EXT_DOS, organizationId: ORG_UNO },
      }),
    ).rejects.toThrow();
  });
});

describe("la clave foránea protege la integridad", () => {
  it("no se puede vincular a una organización inexistente ni por debajo", async () => {
    await expect(
      prisma.organizacionExterna.create({
        data: { proveedor: "plataforma", externalId: EXT_HUERFANO, organizationId: "fantasma" },
      }),
    ).rejects.toThrow();
  });

  it("borrar una organización con correspondencia se rechaza (RESTRICT)", async () => {
    await vincular(EXT_UNO, ORG_UNO);
    await expect(
      sinTenantPorqueEsGlobal("intentar borrar una organización vinculada", () =>
        prisma.organizacion.delete({ where: { id: ORG_UNO } }),
      ),
    ).rejects.toThrow();
    // Borrar en cascada dejaría a Plataforma apuntando a la nada y convertiría
    // un borrado administrativo en una pérdida de acceso silenciosa.
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).toBe(ORG_UNO);
  });
});

// ── Aislamiento ──────────────────────────────────────────────────────────────

describe("cada externo llega a su organización y a ninguna otra", () => {
  beforeEach(async () => {
    await vincular(EXT_UNO, ORG_UNO);
    await vincular(EXT_DOS, ORG_DOS);
  });

  it("cada uno resuelve al suyo", async () => {
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).toBe(ORG_UNO);
    expect(await resolverOrganizacion("plataforma", EXT_DOS)).toBe(ORG_DOS);
  });

  it("ninguno resuelve al del otro", async () => {
    expect(await resolverOrganizacion("plataforma", EXT_UNO)).not.toBe(ORG_DOS);
    expect(await resolverOrganizacion("plataforma", EXT_DOS)).not.toBe(ORG_UNO);
  });

  it("el contexto que abre cada uno solo ve sus propios datos", async () => {
    // La prueba de que la resolución sirve para lo que se creó: el id que
    // devuelve, pasado a `conTenant`, acota de verdad.
    const org = await resolverOrganizacion("plataforma", EXT_UNO);
    const creado = await conTenant(org!, () =>
      prisma.cliente.create({ data: { nombre: "De la uno", tipo: "MINORISTA" } }),
    );
    expect(creado.organizationId).toBe(ORG_UNO);

    const otra = await resolverOrganizacion("plataforma", EXT_DOS);
    const visto = await conTenant(otra!, () =>
      prisma.cliente.findUnique({ where: { id: creado.id } }),
    );
    expect(visto).toBeNull();

    await conTenant(ORG_UNO, () => prisma.cliente.delete({ where: { id: creado.id } }));
  });

  it("una organización sin vínculo no es alcanzable desde fuera", async () => {
    const externos = await prisma.organizacionExterna.findMany({
      where: { organizationId: ORG_SIN_VINCULO },
    });
    expect(externos).toEqual([]);
  });
});

// ── Salida saneada ───────────────────────────────────────────────────────────

describe("el identificador externo se recorta al escribirlo", () => {
  it("solo deja los ocho primeros caracteres", () => {
    expect(redactarExterno(EXT_UNO)).toBe("11111111…");
    expect(redactarExterno(EXT_UNO)).not.toContain(EXT_UNO.slice(9));
  });

  it("una cadena corta se oculta entera", () => {
    expect(redactarExterno("abc")).toBe("********");
  });
});
