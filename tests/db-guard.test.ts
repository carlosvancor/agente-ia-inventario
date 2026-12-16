import { describe, it, expect } from "vitest";
import {
  assertLocalDb,
  DbGuardError,
  BASE_DEMO,
  BASE_ENSAYO,
  BASES_PERMITIDAS,
  BANDERA_DEMO,
  PUERTO_ESPERADO,
  BASES_PROHIBIDAS,
  BASES_EFIMERAS,
} from "../scripts/db-guard";

/**
 * Pruebas del guardián del seed sintético.
 *
 * NO necesitan PostgreSQL, ni `.env`, ni red: `assertLocalDb` es una función
 * pura que recibe la URL como parámetro. Las URLs de aquí son inventadas y sus
 * contraseñas son literales de prueba sin ningún valor.
 *
 * Lo que se está protegiendo es un `deleteMany()` sobre siete modelos. Por eso
 * la mitad de estas pruebas comprueban RECHAZOS: dejar pasar una URL mala
 * cuesta la base entera.
 */

const CLAVE = "clave-de-prueba-sin-valor";

/** Destino por defecto de las pruebas: el ensayo, que no exige bandera. */
const ok = `postgresql://CASD:${CLAVE}@localhost:5433/${BASE_ENSAYO}`;
const urlDemo = `postgresql://CASD:${CLAVE}@localhost:5433/${BASE_DEMO}`;

const rechaza =
  (url: string | undefined, argv: readonly string[] = []) =>
  () =>
    assertLocalDb(url, argv);

describe("assertLocalDb — lo que acepta", () => {
  it("acepta el ensayo en localhost:5433 sin necesidad de bandera", () => {
    expect(rechaza(ok)).not.toThrow();
  });

  it("acepta 127.0.0.1 igual que localhost", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@127.0.0.1:5433/${BASE_ENSAYO}`)).not.toThrow();
  });

  it("acepta IPv6 loopback", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@[::1]:5433/${BASE_ENSAYO}`)).not.toThrow();
  });

  it("acepta el esquema corto postgres://", () => {
    expect(rechaza(`postgres://CASD:${CLAVE}@localhost:5433/${BASE_ENSAYO}`)).not.toThrow();
  });

  it("acepta parámetros de consulta añadidos", () => {
    expect(rechaza(`${ok}?schema=public&connection_limit=5`)).not.toThrow();
  });

  it("devuelve el nombre de la base aceptada", () => {
    expect(assertLocalDb(ok)).toBe(BASE_ENSAYO);
    expect(assertLocalDb(urlDemo, [BANDERA_DEMO])).toBe(BASE_DEMO);
  });
});

describe("assertLocalDb — la demo exige bandera explícita", () => {
  // El cerrojo que invierte el peligro: el destino cómodo es el desechable.
  it("RECHAZA la demo cuando no se pasa --confirmar-demo", () => {
    expect(rechaza(urlDemo)).toThrow(DbGuardError);
  });

  it("el mensaje dice qué falta y ofrece el ensayo como alternativa", () => {
    try {
      assertLocalDb(urlDemo, []);
      throw new Error("debería haber lanzado");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain(BANDERA_DEMO);
      expect(msg).toContain(BASE_ENSAYO);
      expect(msg).not.toContain(CLAVE);
    }
  });

  it("ACEPTA la demo cuando la bandera está presente", () => {
    expect(rechaza(urlDemo, [BANDERA_DEMO])).not.toThrow();
  });

  it("acepta la bandera entre otros argumentos de la línea de órdenes", () => {
    expect(
      rechaza(urlDemo, ["node", "seed.ts", "--semilla=99", BANDERA_DEMO]),
    ).not.toThrow();
  });

  it("una bandera parecida NO sirve: la coincidencia es exacta", () => {
    for (const casi of [
      "--confirmar",
      "--confirmar-demo=true",
      "confirmar-demo",
      "--CONFIRMAR-DEMO",
      "--confirmar-demos",
    ]) {
      expect(rechaza(urlDemo, [casi])).toThrow(DbGuardError);
    }
  });

  it("la bandera NO salta el resto de cerrojos: sigue rechazando plataforma", () => {
    expect(
      rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/plataforma`, [BANDERA_DEMO]),
    ).toThrow(DbGuardError);
    expect(
      rechaza(`postgresql://CASD:${CLAVE}@localhost:5432/${BASE_DEMO}`, [BANDERA_DEMO]),
    ).toThrow(DbGuardError);
    expect(
      rechaza(`postgresql://CASD:${CLAVE}@db.supabase.co:5433/${BASE_DEMO}`, [BANDERA_DEMO]),
    ).toThrow(DbGuardError);
  });

  it("la bandera no habilita el ensayo de más ni de menos", () => {
    expect(rechaza(ok, [BANDERA_DEMO])).not.toThrow();
  });
});

describe("assertLocalDb — bases protegidas", () => {
  // El caso que motivó endurecer el guardián: `plataforma` está en localhost,
  // así que el guardián anterior la habría aceptado.
  it("RECHAZA plataforma aunque esté en localhost", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/plataforma`)).toThrow(DbGuardError);
  });

  it("RECHAZA postgres", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/postgres`)).toThrow(DbGuardError);
  });

  it("RECHAZA plataforma_hibrida", () => {
    expect(
      rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/plataforma_hibrida`),
    ).toThrow(DbGuardError);
  });

  it("rechaza todas las bases de la lista de prohibidas", () => {
    for (const base of BASES_PROHIBIDAS) {
      expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/${base}`)).toThrow(DbGuardError);
    }
  });

  it("RECHAZA cualquier otra base, aunque no esté en la lista", () => {
    for (const base of ["bot_inventario_test", "otra_cosa", "bot_inventario2", "BOT_INVENTARIO"]) {
      expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:5433/${base}`)).toThrow(DbGuardError);
    }
  });
});

describe("assertLocalDb — puerto", () => {
  // 5432 es el de Plataforma. Es el error más fácil de cometer.
  it("RECHAZA el 5432 de Plataforma", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:5432/${BASE_ENSAYO}`)).toThrow(DbGuardError);
  });

  it("RECHAZA una URL sin puerto, porque Postgres asumiría 5432", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@localhost/${BASE_ENSAYO}`)).toThrow(DbGuardError);
  });

  it("RECHAZA cualquier puerto que no sea el del piloto", () => {
    for (const p of [5434, 5555, 15433, 80]) {
      expect(rechaza(`postgresql://CASD:${CLAVE}@localhost:${p}/${BASE_ENSAYO}`)).toThrow(DbGuardError);
    }
  });
});

describe("assertLocalDb — host", () => {
  it("RECHAZA hosts remotos", () => {
    for (const h of ["db.ejemplo.com", "10.0.0.5", "192.168.1.20", "host.docker.internal"]) {
      expect(rechaza(`postgresql://CASD:${CLAVE}@${h}:5433/${BASE_ENSAYO}`)).toThrow(DbGuardError);
    }
  });

  it("RECHAZA 0.0.0.0, que el guardián anterior sí aceptaba", () => {
    expect(rechaza(`postgresql://CASD:${CLAVE}@0.0.0.0:5433/${BASE_ENSAYO}`)).toThrow(DbGuardError);
  });

  it("RECHAZA proveedores gestionados", () => {
    for (const h of ["db.supabase.co", "ep-x.neon.tech", "x.railway.app", "x.rds.amazonaws.com"]) {
      expect(rechaza(`postgresql://CASD:${CLAVE}@${h}:5433/${BASE_ENSAYO}`)).toThrow(DbGuardError);
    }
  });
});

describe("assertLocalDb — entradas mal formadas", () => {
  it("RECHAZA una URL ausente", () => {
    expect(rechaza(undefined)).toThrow(DbGuardError);
  });

  it("RECHAZA una cadena vacía o en blanco", () => {
    expect(rechaza("")).toThrow(DbGuardError);
    expect(rechaza("   ")).toThrow(DbGuardError);
  });

  it("RECHAZA algo que no es una URL", () => {
    expect(rechaza("no-soy-una-url")).toThrow(DbGuardError);
  });

  it("RECHAZA otro protocolo", () => {
    expect(rechaza(`mysql://CASD:${CLAVE}@localhost:5433/${BASE_ENSAYO}`)).toThrow(DbGuardError);
  });
});

describe("assertLocalDb — el error no filtra la credencial", () => {
  // Un mensaje de error acaba en logs y en pantallas. No puede llevar la clave.
  it("el mensaje nombra el problema pero nunca la contraseña", () => {
    for (const mala of [
      `postgresql://CASD:${CLAVE}@localhost:5433/plataforma`,
      `postgresql://CASD:${CLAVE}@localhost:5432/${BASE_ENSAYO}`,
      `postgresql://CASD:${CLAVE}@db.supabase.co:5433/${BASE_ENSAYO}`,
    ]) {
      try {
        assertLocalDb(mala);
        throw new Error("debería haber lanzado");
      } catch (e) {
        const msg = (e as Error).message;
        expect(msg).not.toContain(CLAVE);
        expect(msg).not.toContain("CASD:");
        expect(msg).toContain("ABORTADO");
      }
    }
  });
});

describe("constantes del guardián", () => {
  it("las bases permitidas y el puerto son los del piloto", () => {
    expect(BASE_DEMO).toBe("bot_inventario");
    expect(BASE_ENSAYO).toBe("bot_inventario_ensayo");
    expect(PUERTO_ESPERADO).toBe(5433);
  });

  it("la lista de permitidas es exactamente la esperada, y ninguna prohibida se cuela", () => {
    // Ensayo, las copias desechables de ensayo de regeneración, y la demo.
    // La demo va la última: es la que exige bandera.
    expect(BASES_PERMITIDAS).toEqual([BASE_ENSAYO, ...BASES_EFIMERAS, BASE_DEMO]);
    for (const prohibida of BASES_PROHIBIDAS) {
      expect(BASES_PERMITIDAS).not.toContain(prohibida);
    }
  });

  it("las copias efímeras son nombres propios, no un patrón abierto", () => {
    // Si algún día esto se convirtiera en un prefijo del tipo
    // `bot_inventario_*`, cualquier base nueva entraría sola. La lista tiene
    // que seguir siendo un puñado de nombres escritos a mano.
    expect(BASES_EFIMERAS.length).toBeLessThanOrEqual(4);
    for (const b of BASES_EFIMERAS) {
      expect(b).not.toBe(BASE_DEMO);
      expect(b).not.toBe(BASE_ENSAYO);
    }
  });

  it("una copia efímera se acepta SIN bandera, la demo sigue exigiéndola", () => {
    for (const b of BASES_EFIMERAS) {
      expect(assertLocalDb(`postgresql://CASD:${CLAVE}@localhost:5433/${b}`)).toBe(b);
    }
    // Y el cerrojo de la demo no se ha aflojado al ampliar la lista.
    expect(() =>
      assertLocalDb(`postgresql://CASD:${CLAVE}@localhost:5433/${BASE_DEMO}`, []),
    ).toThrow(DbGuardError);
  });

  it("plataforma está en la lista de protegidas", () => {
    expect(BASES_PROHIBIDAS).toContain("plataforma");
    expect(BASES_PROHIBIDAS).toContain("postgres");
    expect(BASES_PROHIBIDAS).toContain("plataforma_hibrida");
  });
});
