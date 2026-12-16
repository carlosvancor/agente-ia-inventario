import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { conTenant, sinTenantPorqueEsGlobal } from "../src/tenancy/contexto";
import {
  iniciarEjecucion,
  finalizarEjecucion,
  ACTOR_SISTEMA,
} from "../src/services/auditoria.service";
import { ORG_PRUEBAS } from "./setup";

/**
 * Una corrida siempre se puede cerrar, por rápida que sea.
 *
 * ── El defecto que esta suite fija ───────────────────────────────────────────
 *
 * `fechaInicio` nacía con el `DEFAULT now()` de PostgreSQL y `fechaFin` con un
 * `new Date()` de Node. Dos relojes. En una corrida de menos de un milisegundo
 * bastaba una fracción de desfase para que el fin quedara ANTES que el inicio,
 * y entonces el CHECK `AuditoriaEjecucion_fin_despues_de_inicio` abortaba el
 * cierre.
 *
 * La consecuencia no era cosmética: la fila se quedaba con `fechaFin` nula, es
 * decir marcada como una corrida que nunca terminó. Y `traslados.service.ts`
 * documenta que una fila abierta ES la señal de que algo no terminó — así que
 * el defecto fabricaba señales falsas de corrida interrumpida.
 *
 * Se medía en tres de cada cinco pasadas de `auditoria.service.test.ts`.
 *
 * ── Por qué la prueba repite tantas veces ────────────────────────────────────
 *
 * Porque era una carrera. Un solo cierre pasaba casi siempre, y por eso el
 * defecto sobrevivió: parecía una prueba frágil y no un fallo. Con cincuenta
 * cierres seguidos, el hueco de un milisegundo se visita muchas veces.
 */

const ACTOR = "reloj@ejemplo.invalid";

async function limpiar() {
  await conTenant(ORG_PRUEBAS, () =>
    prisma.auditoriaEjecucion.deleteMany({ where: { actorEmail: { in: [ACTOR, ACTOR_SISTEMA] } } }),
  );
}

beforeAll(async () => {
  await sinTenantPorqueEsGlobal("asegurar la organización de la prueba", () =>
    prisma.organizacion.upsert({
      where: { id: ORG_PRUEBAS },
      update: {},
      create: { id: ORG_PRUEBAS, nombre: "Organización de pruebas" },
    }),
  );
  await limpiar();
});

afterAll(limpiar);
beforeEach(limpiar);

/** Abre y cierra una corrida lo más rápido posible, sin nada en medio. */
const abrirYCerrar = () =>
  conTenant(ORG_PRUEBAS, async () => {
    const id = await iniciarEjecucion("SIMULACION", { actorEmail: ACTOR });
    await finalizarEjecucion(id, { estado: "EXITOSO" });
    return id;
  });

// ── A. Orden temporal ────────────────────────────────────────────────────────

describe("un cierre inmediato nunca viola el CHECK", () => {
  it("cincuenta aperturas y cierres seguidos, sin un solo fallo", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 50; i++) {
      // Sin `await` de por medio ni trabajo intercalado: es el caso que
      // rompía. Si el CHECK saltara una sola vez, esto lanza.
      ids.push(await abrirYCerrar());
    }
    expect(ids).toHaveLength(50);

    const filas = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findMany({
        where: { id: { in: ids } },
        select: { id: true, fechaInicio: true, fechaFin: true },
      }),
    );
    expect(filas).toHaveLength(50);

    for (const f of filas) {
      expect(f.fechaFin, `la corrida ${f.id} quedó abierta`).not.toBeNull();
      expect(
        f.fechaFin!.getTime(),
        `la corrida ${f.id} termina antes de empezar`,
      ).toBeGreaterThanOrEqual(f.fechaInicio.getTime());
    }
  }, 120_000);

  it("ninguna corrida cerrada queda con fechaFin nula", async () => {
    const id = await abrirYCerrar();
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(fila!.fechaFin).not.toBeNull();
  });

  it("ninguna corrida cerrada tiene duración negativa", async () => {
    const id = await abrirYCerrar();
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    const duracion = fila!.fechaFin!.getTime() - fila!.fechaInicio.getTime();
    expect(duracion).toBeGreaterThanOrEqual(0);
  });

  it("una corrida abierta conserva fechaFin nula hasta que se cierra", async () => {
    const id = await conTenant(ORG_PRUEBAS, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );
    const abierta = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    // Es la señal que el sistema usa para detectar corridas interrumpidas. Si
    // el cierre fallara, esta señal se dispararía sin motivo.
    expect(abierta!.fechaFin).toBeNull();

    await conTenant(ORG_PRUEBAS, () => finalizarEjecucion(id, { estado: "EXITOSO" }));
    const cerrada = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(cerrada!.fechaFin).not.toBeNull();
  });
});

// ── B. Integridad: el CHECK sigue defendiendo ────────────────────────────────

describe("el CHECK no se ha relajado", () => {
  it("PostgreSQL sigue rechazando un fin anterior al inicio", async () => {
    const id = await conTenant(ORG_PRUEBAS, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );
    // Se escribe por debajo del servicio a propósito: lo que se comprueba es
    // que la BASE lo impide, no que el servicio se acuerde de no hacerlo.
    await expect(
      conTenant(ORG_PRUEBAS, () =>
        prisma.auditoriaEjecucion.update({
          where: { id },
          data: { fechaFin: new Date(2000, 0, 1) },
        }),
      ),
    ).rejects.toThrow();
  });

  it("la igualdad sí se admite: una corrida puede durar cero", async () => {
    const id = await conTenant(ORG_PRUEBAS, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id }, select: { fechaInicio: true } }),
    );
    // `>=` y no `>`: con precisión de milisegundos, una corrida instantánea
    // puede empezar y acabar en la misma marca. Exigir `>` obligaría a inventar
    // un milisegundo.
    await expect(
      conTenant(ORG_PRUEBAS, () =>
        prisma.auditoriaEjecucion.update({
          where: { id },
          data: { fechaFin: fila!.fechaInicio },
        }),
      ),
    ).resolves.toBeTruthy();
  });
});

// ── C. Lo que el cierre NO cambia ────────────────────────────────────────────

describe("el cierre conserva lo demás", () => {
  it("el actor humano se mantiene", async () => {
    const id = await abrirYCerrar();
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(fila!.actorEmail).toBe(ACTOR);
    expect(fila!.actorEmail).not.toBe("agente@inventario.local");
  });

  it("el modo y el estado se registran", async () => {
    const id = await abrirYCerrar();
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(fila!.modo).toBe("SIMULACION");
    expect(fila!.estado).toBe("EXITOSO");
  });

  it("correlationId sigue existiendo y no lo pisa el cierre", async () => {
    const id = await conTenant(ORG_PRUEBAS, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );
    const marca = "11111111-1111-4111-8111-111111111111";
    await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.update({ where: { id }, data: { correlationId: marca } }),
    );
    await conTenant(ORG_PRUEBAS, () => finalizarEjecucion(id, { estado: "EXITOSO" }));
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(fila!.correlationId).toBe(marca);
  });

  it("el error se recorta pero no se pierde", async () => {
    const id = await conTenant(ORG_PRUEBAS, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );
    await conTenant(ORG_PRUEBAS, () =>
      finalizarEjecucion(id, { estado: "FALLIDO", error: "x".repeat(900) }),
    );
    const fila = await conTenant(ORG_PRUEBAS, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id } }),
    );
    expect(fila!.error).toHaveLength(500);
    expect(fila!.estado).toBe("FALLIDO");
  });
});

// ── D. El aislamiento no se ha aflojado ──────────────────────────────────────

describe("la lectura del reloj sigue acotada a la organización", () => {
  const ORG_VECINA = "org-reloj-vecina";

  beforeAll(async () => {
    await sinTenantPorqueEsGlobal("crear la organización vecina", () =>
      prisma.organizacion.upsert({
        where: { id: ORG_VECINA },
        update: {},
        create: { id: ORG_VECINA, nombre: "Vecina del reloj" },
      }),
    );
  });

  afterAll(async () => {
    await conTenant(ORG_VECINA, () => prisma.auditoriaEjecucion.deleteMany({}));
    await sinTenantPorqueEsGlobal("retirar la vecina", () =>
      prisma.organizacion.deleteMany({ where: { id: ORG_VECINA } }),
    );
  });

  it("no se puede cerrar la corrida de otra organización", async () => {
    const ajena = await conTenant(ORG_VECINA, () =>
      iniciarEjecucion("SIMULACION", { actorEmail: ACTOR }),
    );

    // Desde otra organización, ese id no existe: ni la lectura del reloj ni el
    // update lo encuentran.
    await expect(
      conTenant(ORG_PRUEBAS, () => finalizarEjecucion(ajena, { estado: "EXITOSO" })),
    ).rejects.toThrow();

    const sigueAbierta = await conTenant(ORG_VECINA, () =>
      prisma.auditoriaEjecucion.findFirst({ where: { id: ajena } }),
    );
    expect(sigueAbierta!.fechaFin).toBeNull();
  });

  it("sin contexto de organización, el cierre falla cerrado", async () => {
    const id = await abrirYCerrar();
    // Hay que retirar el respaldo del arnés: `tests/setup.ts` da una
    // organización por defecto a todas las pruebas, y aquí se quiere el estado
    // real de producción, que es "no hay ninguna". Es lo mismo que hace
    // `tenancy-fail-closed.test.ts`.
    const { fijarTenantPorDefecto } = await import("../src/tenancy/contexto");
    try {
      fijarTenantPorDefecto(null);
      // `orgParaSql` exige contexto: fuera de uno, ni se lee el reloj.
      await expect(finalizarEjecucion(id, { estado: "EXITOSO" })).rejects.toThrow();
    } finally {
      fijarTenantPorDefecto(ORG_PRUEBAS);
    }
  });
});
