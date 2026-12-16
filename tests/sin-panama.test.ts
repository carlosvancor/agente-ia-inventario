import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { SEDES, validarPesos } from "../scripts/lib/sedes";

/**
 * Red de seguridad contra la regresión de Panamá.
 *
 * ── Qué pasó ─────────────────────────────────────────────────────────────────
 *
 * El piloto se sembró originalmente con diez sedes panameñas (SUC-001 "Bodega
 * Principal", San Miguelito, Chorrera…). Después se regeneró con quince sedes
 * colombianas, pero quedaron dos restos:
 *
 *   · `src/seed_sucursales.ts` seguía en el árbol con el catálogo panameño. Como
 *     hacía `upsert` por código y los códigos nuevos eran otros, ejecutarlo no
 *     habría corregido nada: habría AÑADIDO diez sedes con ids 16..25.
 *   · El dashboard llevaba las diez sedes escritas a mano. Sus ids existían en la
 *     base pero apuntaban a sucursales colombianas distintas, así que una venta
 *     se mostraba en una sede y descontaba stock de otra.
 *
 * Los dos se han corregido. Esta prueba existe para que no vuelvan: una
 * regresión así no rompe nada visiblemente, solo produce datos equivocados.
 *
 * ── Por qué se buscan estos términos y no "Panamá" a secas ───────────────────
 *
 * "Santiago", "David" y "Colón" son nombres demasiado comunes para buscarlos
 * sueltos. Se usan los que no admiten confusión: topónimos que solo existen
 * allí, las provincias, el prefijo de código y la moneda.
 */

const RAIZ = join(__dirname, "..");

/** Términos que no pueden aparecer en el código activo. */
const PROHIBIDOS = [
  "SUC-0", // prefijo de los códigos panameños
  "San Miguelito",
  "Chorrera",
  "Tocumen",
  "Penonomé",
  "Chitré",
  "Las Tablas",
  "Bodega Principal",
  "Ciudad de Panamá",
  "Chiriquí",
  "Veraguas",
  "Coclé",
  "Los Santos",
  "es-PA", // locale de Panamá en el dashboard
  "B/.", // símbolo del balboa
];

const EXTENSIONES = [".ts", ".js", ".html"];
const EXCLUIDOS = new Set(["node_modules", "dist", ".git", "coverage"]);

function archivosDe(dir: string): string[] {
  const salida: string[] = [];
  for (const entrada of readdirSync(dir)) {
    if (EXCLUIDOS.has(entrada)) continue;
    const ruta = join(dir, entrada);
    if (statSync(ruta).isDirectory()) salida.push(...archivosDe(ruta));
    else if (EXTENSIONES.some((e) => entrada.endsWith(e))) salida.push(ruta);
  }
  return salida;
}

/**
 * Este archivo se excluye a sí mismo: contiene la lista de términos prohibidos
 * y se delataría en cada ejecución.
 */
const ESTE_ARCHIVO = __filename;

describe("no queda rastro de las sedes panameñas", () => {
  const objetivos = [
    ...archivosDe(join(RAIZ, "src")),
    ...archivosDe(join(RAIZ, "scripts")),
    join(RAIZ, "dashboard_inventario.html"),
  ].filter((f) => f !== ESTE_ARCHIVO);

  it("hay archivos que revisar (la prueba no pasa por estar vacía)", () => {
    expect(objetivos.length).toBeGreaterThan(20);
  });

  for (const termino of PROHIBIDOS) {
    it(`ningún archivo activo contiene "${termino}"`, () => {
      const culpables: string[] = [];
      for (const archivo of objetivos) {
        const texto = readFileSync(archivo, "utf8");
        if (texto.includes(termino)) culpables.push(relative(RAIZ, archivo));
      }
      expect(culpables, `"${termino}" reaparece en: ${culpables.join(", ")}`).toEqual([]);
    });
  }

  it("el seed panameño ya no existe", () => {
    expect(() => statSync(join(RAIZ, "src/seed_sucursales.ts"))).toThrow();
  });

  it("package.json no ofrece ningún comando que lo ejecute", () => {
    const pkg = JSON.parse(readFileSync(join(RAIZ, "package.json"), "utf8"));
    const scripts: Record<string, string> = pkg.scripts ?? {};
    expect(Object.keys(scripts)).not.toContain("db:seed:sedes");
    for (const [nombre, orden] of Object.entries(scripts)) {
      expect(orden, `el script "${nombre}" invoca el seed eliminado`).not.toContain(
        "seed_sucursales",
      );
    }
  });
});

describe("el catálogo colombiano es único y coherente", () => {
  it("son 15 sedes con códigos únicos y pesos que suman 100", () => {
    expect(SEDES).toHaveLength(15);
    expect(() => validarPesos()).not.toThrow();
  });

  it("ninguna sede usa el prefijo de códigos antiguo", () => {
    for (const s of SEDES) expect(s.codigo).not.toMatch(/^SUC-/);
  });

  it("todas tienen ciudad y departamento", () => {
    for (const s of SEDES) {
      expect(s.ciudad.length).toBeGreaterThan(0);
      expect(s.departamento.length).toBeGreaterThan(0);
    }
  });

  it("el catálogo no está duplicado: solo un archivo declara los códigos", () => {
    // Se exige que aparezcan el primero Y el último para no señalar a quien
    // mencione un código suelto en un comentario o en un ejemplo.
    const declaran = [
      ...archivosDe(join(RAIZ, "src")),
      ...archivosDe(join(RAIZ, "scripts")),
    ]
      .filter((f) => f !== ESTE_ARCHIVO)
      .filter((f) => {
        const t = readFileSync(f, "utf8");
        return t.includes('"BOG-01"') && t.includes('"PAST-01"');
      })
      .map((f) => relative(RAIZ, f).split("\\").join("/"));

    expect(declaran).toEqual(["scripts/lib/sedes.ts"]);
  });
});

describe("el PRNG no se cuela en el runtime", () => {
  it("nada de src/ importa el generador determinista de los seeds", () => {
    const culpables = archivosDe(join(RAIZ, "src")).filter((f) => {
      const t = readFileSync(f, "utf8");
      return /from\s+["'].*lib\/prng["']/.test(t);
    });
    expect(culpables.map((f) => relative(RAIZ, f))).toEqual([]);
  });

  it("los seeds no usan Math.random directamente", () => {
    const culpables = [
      join(RAIZ, "scripts/seed_sintetico_15000.ts"),
      join(RAIZ, "scripts/seed_comercial.ts"),
    ].filter((f) => readFileSync(f, "utf8").includes("Math.random("));
    expect(culpables.map((f) => relative(RAIZ, f))).toEqual([]);
  });
});
