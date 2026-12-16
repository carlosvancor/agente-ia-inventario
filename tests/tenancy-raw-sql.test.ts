import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { MODELOS_CON_TENANT } from "../src/tenancy/prisma-tenant";

/**
 * Ninguna consulta cruda del runtime puede olvidarse del filtro de organización.
 *
 * ── Por qué hace falta una prueba que lee código fuente ──────────────────────
 *
 * La extensión de Prisma protege las 109 llamadas a `prisma.modelo.operacion()`
 * porque Prisma sabe qué son. Con `$queryRaw` no sabe nada: recibe una cadena y
 * la manda. **Ninguna extensión puede inyectar un `WHERE` en un texto que no
 * interpreta.**
 *
 * Así que las consultas crudas llevan su filtro escrito a mano, y lo escrito a
 * mano se olvida. Esta prueba es la red: si alguien añade una consulta cruda
 * sobre una tabla con inquilino y no la acota, falla aquí en vez de servir las
 * filas de todos los clientes en silencio.
 *
 * ── Qué comprueba, y qué no ──────────────────────────────────────────────────
 *
 * Comprueba que cada bloque `$queryRaw` de `src/` que nombra una tabla con
 * inquilino menciona `organizationId`. NO comprueba que el filtro sea correcto
 * —eso lo hacen las suites de aislamiento, ejecutando las consultas de verdad—.
 * Es un detector de olvidos, no un verificador de SQL.
 */

const RAIZ = join(__dirname, "..");

/**
 * Solo se escanea `src/`, que es lo que atiende peticiones.
 *
 * `scripts/` queda fuera y no es un descuido: sus seeds corren desde la línea
 * de comandos contra una organización y una sola, con el guardián de
 * `db-guard.ts` decidiendo a qué base pueden escribir. Sus consultas crudas
 * están contadas más abajo para que su número no crezca sin que nadie lo note.
 */
const DIR_RUNTIME = join(RAIZ, "src");

/** Consultas crudas de `scripts/` conocidas y aceptadas, con su motivo. */
const DEUDA_EN_SCRIPTS = 6;

/**
 * Bloques que interpolan un fragmento SQL construido aparte.
 *
 * El detector lee el texto de la plantilla, así que un `${filtroSql}` le parece
 * una consulta sin filtro aunque el fragmento sí lo lleve. En vez de aflojar la
 * regla para todos, se nombran uno por uno con su justificación: una excepción
 * que hay que escribir es una excepción que alguien revisa.
 */
const REVISADAS_A_MANO: { archivo: string; motivo: string }[] = [
  {
    archivo: "src/services/reportes.service.ts",
    motivo:
      "interpola ${filtroSql}, que se construye unas líneas más arriba y empieza " +
      'por WHERE "organizationId" = ${orgSql}. El filtro está, pero fuera de la ' +
      "plantilla que este detector lee.",
  },
];

/**
 * El propio modulo de tenancy queda fuera del escaneo.
 *
 * `orgParaSql` compone la cadena "$queryRaw(nombre)" para el mensaje de error,
 * y el detector la lee como si fuera una consulta. No lo es: ahi no hay SQL.
 * Excluir el directorio es mas honesto que aflojar la expresion, porque
 * `src/tenancy/` no ejecuta ni una consulta de negocio.
 */
const FUERA = new Set(["tenancy"]);

function archivosTs(dir: string): string[] {
  const salida: string[] = [];
  for (const entrada of readdirSync(dir)) {
    if (FUERA.has(entrada)) continue;
    const ruta = join(dir, entrada);
    if (statSync(ruta).isDirectory()) salida.push(...archivosTs(ruta));
    else if (entrada.endsWith(".ts")) salida.push(ruta);
  }
  return salida;
}

/**
 * Quita comentarios antes de buscar.
 *
 * Sin esto, un comentario que MENCIONA `$queryRaw` —como los que explican por
 * qué las consultas crudas necesitan filtro— cuenta como una consulta y la
 * prueba falla contra su propia documentación. Pasó en la primera versión.
 */
function sinComentarios(texto: string): string {
  return texto.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

interface Bloque {
  archivo: string;
  linea: number;
  sql: string;
}

function bloquesCrudos(dir: string): Bloque[] {
  const salida: Bloque[] = [];
  for (const ruta of archivosTs(dir)) {
    const original = readFileSync(ruta, "utf8");
    const texto = sinComentarios(original);
    const re = /\$queryRaw(?:Unsafe)?(?:<[^>]*>)?\s*[`(]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(texto)) !== null) {
      const abre = m[0].endsWith("`") ? "`" : ")";
      const inicio = m.index + m[0].length;
      const fin = texto.indexOf(abre, inicio);
      if (fin < 0) continue;
      salida.push({
        archivo: relative(RAIZ, ruta).replace(/\\/g, "/"),
        linea: original.slice(0, original.indexOf(m[0])).split("\n").length,
        sql: texto.slice(inicio, fin),
      });
    }
  }
  return salida;
}

/** Las tablas con inquilino que el SQL nombra entre comillas. */
function tablasDelSql(sql: string): string[] {
  const nombradas = new Set<string>();
  for (const m of sql.matchAll(/(?:FROM|JOIN|UPDATE|INTO)\s+"(\w+)"/gi)) {
    nombradas.add(m[1]);
  }
  return [...nombradas].filter((t) => MODELOS_CON_TENANT.has(t));
}

const bloques = bloquesCrudos(DIR_RUNTIME);
const exentos = new Set(REVISADAS_A_MANO.map((r) => r.archivo));

describe("el inventario de consultas crudas del runtime", () => {
  it("encuentra consultas que revisar (la prueba no pasa por estar vacía)", () => {
    // Sin esta guarda, un cambio que rompiera el detector dejaría la suite en
    // verde sin haber revisado nada. Es el mismo error que ya apareció en
    // `sin-panama.test.ts`.
    expect(bloques.length).toBeGreaterThanOrEqual(10);
  });

  it("las excepciones revisadas a mano son pocas y están justificadas", () => {
    expect(REVISADAS_A_MANO.length).toBeLessThanOrEqual(2);
    for (const r of REVISADAS_A_MANO) {
      expect(r.motivo.length).toBeGreaterThan(40);
    }
  });
});

describe("toda consulta cruda sobre una tabla con inquilino lleva su filtro", () => {
  const conInquilino = bloques.filter((b) => tablasDelSql(b.sql).length > 0);

  it("hay consultas de este tipo que comprobar", () => {
    expect(conInquilino.length).toBeGreaterThanOrEqual(10);
  });

  for (const b of conInquilino) {
    const tablas = tablasDelSql(b.sql).join(", ");
    it(`${b.archivo}:${b.linea} (${tablas}) filtra por organizationId`, () => {
      const filtrada = b.sql.includes("organizationId") || exentos.has(b.archivo);
      expect(
        filtrada,
        `La consulta cruda de ${b.archivo}:${b.linea} toca ${tablas} y no menciona ` +
          `organizationId. Añade el filtro con orgParaSql(), o documéntala en ` +
          `REVISADAS_A_MANO explicando por qué no lo necesita.`,
      ).toBe(true);
    });
  }

  it("ninguna fija la organización con un literal escrito a mano", () => {
    // Un `organizationId = 'org-x'` pasaría la comprobación de arriba y estaría
    // mal: ataría un inquilino al código en vez de tomarlo del contexto.
    const sospechosas = conInquilino.filter((b) =>
      /"organizationId"\s*=\s*'/.test(b.sql),
    );
    expect(sospechosas.map((b) => `${b.archivo}:${b.linea}`)).toEqual([]);
  });
});

describe("las consultas crudas sin tablas de inquilino se declaran", () => {
  it("las que quedan son triviales o no tocan datos de cliente", () => {
    const sinInquilino = bloques.filter((b) => tablasDelSql(b.sql).length === 0);
    for (const b of sinInquilino) {
      const trivial = /^\s*SELECT\s+1\s*$/i.test(b.sql);
      expect(
        trivial,
        `${b.archivo}:${b.linea} no nombra ninguna tabla con inquilino pero ` +
          `tampoco es un SELECT trivial. Revísala a mano.`,
      ).toBe(true);
    }
  });
});

describe("la deuda de los seeds está contada", () => {
  it("scripts/ no ha ganado consultas crudas nuevas sin revisión", () => {
    const enScripts = bloquesCrudos(join(RAIZ, "scripts")).filter(
      (b) => tablasDelSql(b.sql).length > 0,
    );
    // Estas seis viven en `seed_comercial.ts` y NO llevan filtro. Es deuda
    // conocida y acotada: un seed corre desde la línea de comandos contra una
    // base que el guardián de `db-guard.ts` aprueba, no atiende peticiones de
    // nadie y no puede filtrar datos a un cliente. Se cuentan para que el
    // número no crezca en silencio; corregirlas exige tocar la lógica de seeds,
    // que FC-B deja fuera.
    expect(
      enScripts.length,
      `scripts/ tiene ${enScripts.length} consultas crudas sobre tablas con ` +
        `inquilino y se esperaban ${DEUDA_EN_SCRIPTS}. Si has añadido una, ` +
        `acótala o actualiza este número a propósito.`,
    ).toBe(DEUDA_EN_SCRIPTS);
  });
});
