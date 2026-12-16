import { describe, expect, it } from "vitest";
import { bannerCliente, clientConfig } from "../src/utils/config";

/**
 * El banner de arranque no puede afirmar infraestructura que no se usa.
 *
 * ── Qué decía y por qué importaba ────────────────────────────────────────────
 *
 * "👤 Cliente: Inventario | Hosting: Railway | BD: Supabase", en cada arranque,
 * mientras el piloto corría en local contra su propio PostgreSQL. No venía de
 * una lectura del entorno: eran los valores por defecto del código, escritos
 * cuando se pensaba desplegar así.
 *
 * Es la clase de mentira que sobrevive porque nadie lee un banner, se ojea. Y
 * es la primera línea que ve quien abre la demo, así que empieza dudando de lo
 * que lee después.
 *
 * La corrección no fue borrar las dos palabras: fue que un valor por defecto
 * exprese lo que se sabe. Si nadie declara el hosting, no se inventa.
 */
describe("bannerCliente", () => {
  it("no nombra ninguna infraestructura que el piloto no usa", () => {
    const texto = bannerCliente();
    for (const falsa of ["Railway", "Supabase", "Vercel", "Neon", "Heroku", "AWS"]) {
      expect(texto).not.toContain(falsa);
    }
  });

  it("siempre nombra al cliente", () => {
    expect(bannerCliente()).toContain(clientConfig.clientName);
  });

  it("omite el hosting cuando no está declarado, en vez de suponerlo", () => {
    const texto = bannerCliente({
      clientName: "Inventario",
      hostingProvider: "",
      databaseProvider: "",
    });
    expect(texto).toBe("👤 Cliente: Inventario");
    expect(texto).not.toContain("Hosting");
    expect(texto).not.toContain("BD");
  });

  it("los declara cuando alguien los declara", () => {
    const texto = bannerCliente({
      clientName: "Cliente X",
      hostingProvider: "local",
      databaseProvider: "PostgreSQL propio",
    });
    expect(texto).toBe("👤 Cliente: Cliente X | Hosting: local | BD: PostgreSQL propio");
  });

  it("omite solo la parte que falta, no las dos", () => {
    const texto = bannerCliente({
      clientName: "Cliente X",
      hostingProvider: "local",
      databaseProvider: "",
    });
    expect(texto).toBe("👤 Cliente: Cliente X | Hosting: local");
  });

  it("no filtra host, puerto, URL ni credencial", () => {
    // El banner sale por consola y acaba en registros y capturas. Solo puede
    // llevar etiquetas de configuración, nunca nada de la conexión real.
    const texto = bannerCliente();
    for (const fuga of ["postgres://", "postgresql://", "5433", "localhost", "@", "password"]) {
      expect(texto.toLowerCase()).not.toContain(fuga.toLowerCase());
    }
  });
});
