/**
 * Catálogo ÚNICO de sucursales del piloto. Colombia, 15 sedes.
 *
 * ── Por qué vive aquí y no dentro de un seed ─────────────────────────────────
 *
 * Antes había dos catálogos: éste, dentro de `seed_sintetico_15000.ts`, y uno
 * panameño en `src/seed_sucursales.ts` que seguía vivo y podía reintroducir
 * las sedes antiguas con solo ejecutarlo. Aquel se ha eliminado. Este
 * módulo es ahora la única fuente: los dos seeds lo importan, nadie lo copia.
 *
 * ── El orden ES el id ────────────────────────────────────────────────────────
 *
 * Las sedes se crean en este orden y reciben los ids 1..15 en él. El dashboard,
 * los escenarios de rotación y los pesos comerciales referencian esos ids.
 * REORDENAR ESTA LISTA CAMBIA LOS DATOS EN SILENCIO.
 *
 * ── Los pesos ────────────────────────────────────────────────────────────────
 *
 * `peso` es el porcentaje de ventas que corresponde a cada sede, aprobado por
 * el propietario. Antes el reparto era uniforme y Bogotá Centro vendía lo mismo
 * que Buenaventura, cosa que cualquiera que conozca el país nota al instante.
 * Los pesos NO se sortean: se reparten por cuotas exactas (`repartirPorCuotas`),
 * porque un sorteo converge a la proporción pero no la clava.
 */

export interface Sede {
  codigo: string;
  nombre: string;
  ciudad: string;
  departamento: string;
  /** Porcentaje de ventas de la red. El conjunto debe sumar 100. */
  peso: number;
}

export const SEDES: ReadonlyArray<Sede> = [
  { codigo: "BOG-01", nombre: "Bogotá Centro", ciudad: "Bogotá D.C.", departamento: "Bogotá D.C.", peso: 11 },
  { codigo: "BOG-02", nombre: "Bogotá Norte", ciudad: "Bogotá D.C.", departamento: "Bogotá D.C.", peso: 10 },
  { codigo: "MED-01", nombre: "Medellín Centro", ciudad: "Medellín", departamento: "Antioquia", peso: 10 },
  { codigo: "RIO-01", nombre: "Rionegro", ciudad: "Rionegro", departamento: "Antioquia", peso: 5 },
  { codigo: "CAL-01", nombre: "Cali Centro", ciudad: "Cali", departamento: "Valle del Cauca", peso: 9 },
  { codigo: "BUN-01", nombre: "Buenaventura", ciudad: "Buenaventura", departamento: "Valle del Cauca", peso: 4 },
  { codigo: "BAR-01", nombre: "Barranquilla Centro", ciudad: "Barranquilla", departamento: "Atlántico", peso: 8 },
  { codigo: "CTG-01", nombre: "Cartagena", ciudad: "Cartagena", departamento: "Bolívar", peso: 7 },
  { codigo: "BGA-01", nombre: "Bucaramanga", ciudad: "Bucaramanga", departamento: "Santander", peso: 6 },
  { codigo: "CUC-01", nombre: "Cúcuta", ciudad: "Cúcuta", departamento: "Norte de Santander", peso: 5 },
  { codigo: "MAN-01", nombre: "Manizales", ciudad: "Manizales", departamento: "Caldas", peso: 5 },
  { codigo: "PER-01", nombre: "Pereira", ciudad: "Pereira", departamento: "Risaralda", peso: 5 },
  { codigo: "IBA-01", nombre: "Ibagué", ciudad: "Ibagué", departamento: "Tolima", peso: 5 },
  { codigo: "VIL-01", nombre: "Villavicencio", ciudad: "Villavicencio", departamento: "Meta", peso: 5 },
  { codigo: "PAST-01", nombre: "Pasto", ciudad: "Pasto", departamento: "Nariño", peso: 5 },
];

export const N_SEDES = SEDES.length;

/**
 * Comprueba que los pesos sumen 100 antes de sembrar nada.
 *
 * Es barato y evita el fallo más difícil de ver: unos pesos que suman 97 no dan
 * error en ninguna parte, solo producen una distribución sutilmente equivocada
 * que nadie mira hasta que un cliente pregunta por qué Cali vende de menos.
 */
export function validarPesos(sedes: ReadonlyArray<Sede> = SEDES): void {
  const suma = sedes.reduce((a, s) => a + s.peso, 0);
  if (Math.abs(suma - 100) > 1e-9) {
    throw new Error(
      `Los pesos de las sedes suman ${suma} y deben sumar 100. ` +
        `Revisa scripts/lib/sedes.ts.`,
    );
  }
  const codigos = new Set(sedes.map((s) => s.codigo));
  if (codigos.size !== sedes.length) {
    throw new Error("Hay códigos de sede repetidos en scripts/lib/sedes.ts.");
  }
}

/**
 * Sedes "hermanas" de una dada: las que comparten departamento. Es lo que da
 * sentido al 18 % de compras del cliente fuera de su sede habitual — un cliente
 * de Medellín que a veces compra en Rionegro es creíble; que compre en Pasto,
 * no.
 *
 * Trabaja sobre índices de `SEDES` (0-based), no sobre ids de base de datos.
 */
export function hermanasDe(indice: number): number[] {
  const dep = SEDES[indice].departamento;
  return SEDES.map((s, i) => (i !== indice && s.departamento === dep ? i : -1))
    .filter((i) => i >= 0);
}
