import { describe, expect, it } from "vitest";
import {
  BANDERA_FECHA,
  FechaReferenciaInvalida,
  OFFSET_BOGOTA_MIN,
  ZONA_HORARIA,
  medianocheEnBogota,
  resolverFechaReferencia,
} from "../scripts/lib/fecha-referencia";

/**
 * El ancla temporal de los seeds.
 *
 * No necesitan PostgreSQL, ni `.env`, ni red: `resolverFechaReferencia` recibe
 * `argv` y `env` por parámetro, igual que `resolverSemilla`, justamente para
 * poder probarla sin proceso.
 *
 * Lo que se protege aquí es la reproducibilidad. Antes del Bloque R4-A el ancla
 * era el día natural en curso, así que la misma semilla en días distintos daba
 * datasets distintos: el canon del 5 de septiembre no se podía volver a
 * fabricar el 7. Se descubrió comparando la demo (sembrada el 3, abre su
 * inventario el 7 de marzo) con el ensayo (sembrado el 5, abre el 9).
 */
describe("resolverFechaReferencia", () => {
  it("acepta una fecha explícita y la marca como tal", () => {
    const r = resolverFechaReferencia([`${BANDERA_FECHA}2026-09-05`], {});
    expect(r.iso).toBe("2026-09-05");
    expect(r.explicita).toBe(true);
  });

  it("la interpreta como medianoche en Bogotá, no en UTC ni en la máquina", () => {
    const r = resolverFechaReferencia([`${BANDERA_FECHA}2026-09-05`], {});
    // Medianoche en Bogotá (−05:00) son las 05:00 UTC del mismo día.
    expect(new Date(r.ancla).toISOString()).toBe("2026-09-05T05:00:00.000Z");
  });

  it("da el mismo instante en cualquier zona: no lee la de la máquina", () => {
    // `medianocheEnBogota` es aritmética pura sobre `Date.UTC`. Si alguien la
    // reimplementa con `new Date("2026-09-05")` o con `setHours`, el resultado
    // pasaría a depender del equipo y esta prueba lo delataría.
    expect(medianocheEnBogota(2026, 9, 5)).toBe(Date.parse("2026-09-05T05:00:00Z"));
    expect(OFFSET_BOGOTA_MIN).toBe(-300);
    expect(ZONA_HORARIA).toBe("America/Bogota");
  });

  it("dos resoluciones de la misma fecha dan exactamente el mismo ancla", () => {
    const a = resolverFechaReferencia([`${BANDERA_FECHA}2026-09-05`], {});
    const b = resolverFechaReferencia([`${BANDERA_FECHA}2026-09-05`], {});
    expect(a.ancla).toBe(b.ancla);
  });

  it("la bandera gana a la variable de entorno", () => {
    const r = resolverFechaReferencia([`${BANDERA_FECHA}2026-09-05`], {
      SEED_FECHA_REFERENCIA: "2020-01-01",
    });
    expect(r.iso).toBe("2026-09-05");
  });

  it("acepta la variable de entorno cuando no hay bandera", () => {
    const r = resolverFechaReferencia([], { SEED_FECHA_REFERENCIA: "2026-09-05" });
    expect(r.iso).toBe("2026-09-05");
    expect(r.explicita).toBe(true);
  });

  it("sin fecha cae al día en curso y lo declara NO explícito", () => {
    const r = resolverFechaReferencia([], {});
    expect(r.explicita).toBe(false);
    // Es medianoche local: la hora del ancla no puede llevar minutos sueltos.
    const d = new Date(r.ancla);
    expect(d.getHours()).toBe(0);
    expect(d.getMinutes()).toBe(0);
    expect(d.getSeconds()).toBe(0);
    expect(d.getMilliseconds()).toBe(0);
  });

  describe("rechaza lo que no es una fecha", () => {
    const malas = [
      ["2026-9-5", "sin ceros a la izquierda"],
      ["05-09-2026", "en orden europeo"],
      ["2026/09/05", "con barras"],
      ["hoy", "en palabras"],
      ["2026-13-01", "con mes 13"],
      ["2026-00-10", "con mes 0"],
      ["2026-09-32", "con día 32"],
      ["2026-09-00", "con día 0"],
    ];
    for (const [valor, como] of malas) {
      it(`${como}: "${valor}"`, () => {
        expect(() => resolverFechaReferencia([`${BANDERA_FECHA}${valor}`], {})).toThrow(
          FechaReferenciaInvalida,
        );
      });
    }

    // `Date.UTC(2026, 1, 31)` no falla: desborda silenciosamente al 3 de marzo.
    // Sin la comprobación de ida y vuelta, un seed pedido para el 31 de febrero
    // se sembraría contra otra fecha sin avisar a nadie.
    it("y las que el calendario no tiene, aunque el formato sea válido", () => {
      expect(() => resolverFechaReferencia([`${BANDERA_FECHA}2026-02-31`], {})).toThrow(
        FechaReferenciaInvalida,
      );
      expect(() => resolverFechaReferencia([`${BANDERA_FECHA}2026-04-31`], {})).toThrow(
        FechaReferenciaInvalida,
      );
      // 2026 no es bisiesto.
      expect(() => resolverFechaReferencia([`${BANDERA_FECHA}2026-02-29`], {})).toThrow(
        FechaReferenciaInvalida,
      );
    });

    it("pero sí acepta el 29 de febrero de un año bisiesto", () => {
      const r = resolverFechaReferencia([`${BANDERA_FECHA}2028-02-29`], {});
      expect(r.iso).toBe("2028-02-29");
    });
  });

  it("el mensaje de error nombra la bandera, para que se pueda corregir", () => {
    try {
      resolverFechaReferencia([`${BANDERA_FECHA}mañana`], {});
      throw new Error("debería haber lanzado");
    } catch (e) {
      expect((e as Error).message).toContain(BANDERA_FECHA);
      expect((e as Error).message).toContain("YYYY-MM-DD");
    }
  });
});
