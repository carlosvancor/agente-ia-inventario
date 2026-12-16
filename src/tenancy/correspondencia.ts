import { prisma } from "../utils/prisma";

/**
 * De un identificador externo a una organización de este Agente.
 *
 * ── La regla que sostiene todo el bloque ─────────────────────────────────────
 *
 * **El Agente nunca acepta un `organizationId` propio de un tercero.** Recibe
 * un identificador EXTERNO —el uuid con el que Plataforma nombra a una
 * organización— y lo traduce él mismo. Es el mismo principio que FC-B aplicó a
 * las peticiones HTTP: el inquilino no lo elige quien llama.
 *
 * La diferencia importa en el modo de fallo. Si el mapa viviera en Plataforma y
 * el Agente se creyera el id que le llega, un error allí se convertiría en
 * acceso a los datos de otro cliente. Resolviendo en este lado, un error
 * externo produce `null`, y `null` no entrega nada.
 *
 * ── Por qué esta tabla NO lleva filtro de inquilino ──────────────────────────
 *
 * `OrganizacionExterna` se consulta ANTES de que exista contexto de
 * organización: es justamente lo que lo establece. Por eso no figura en
 * `MODELOS_CON_TENANT` y la extensión de Prisma la deja pasar sin tocarla,
 * igual que a `Organizacion` y a `Rol`.
 *
 * No es un bypass ni hace falta `sinTenantPorqueEsGlobal`: no es que se salte
 * el filtro, es que no es un modelo de inquilino. Incluirla en la lista haría
 * que la resolución fallara cerrada contra sí misma, y el sistema no podría
 * establecer ningún contexto nunca.
 */

/**
 * Sistemas que pueden emitir un identificador externo.
 *
 * Lista **cerrada**. No se acepta un proveedor arbitrario ni desde el CLI ni
 * desde una futura petición: cada proveedor nuevo trae su propio formato de
 * identificador y su propia forma de equivocarse, así que entra uno a uno y con
 * su validación escrita.
 */
export const PROVEEDORES = ["plataforma"] as const;
export type Proveedor = (typeof PROVEEDORES)[number];

/** Un uuid en su forma canónica, con versión y variante. */
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** ¿Es `valor` uno de los proveedores admitidos? */
export function esProveedor(valor: unknown): valor is Proveedor {
  return (
    typeof valor === "string" && (PROVEEDORES as readonly string[]).includes(valor)
  );
}

/**
 * Normaliza un identificador externo, o `null` si no es válido para su
 * proveedor.
 *
 * ── Por qué se normaliza a minúsculas, y por qué eso no crea colisiones ──────
 *
 * Un uuid es hexadecimal: `A1B2…` y `a1b2…` son el MISMO identificador escrito
 * de dos formas. Guardar las dos crearía dos filas para una sola organización,
 * y la restricción de unicidad no lo vería.
 *
 * Normalizar no funde identificadores distintos: dos uuid que difieren en algún
 * dígito siguen difiriendo en minúsculas. Lo único que se pierde es la
 * mayúscula, que no es información.
 */
export function normalizarExterno(
  proveedor: Proveedor,
  externalOrgId: unknown,
): string | null {
  if (typeof externalOrgId !== "string") return null;
  const limpio = externalOrgId.trim();
  if (!limpio) return null;

  if (proveedor === "plataforma") {
    // `platform.organizations.id` es `uuid PRIMARY KEY DEFAULT gen_random_uuid()`.
    // Exigir la forma canónica descarta de entrada un identificador de otro
    // sistema colado por error.
    return UUID.test(limpio) ? limpio.toLowerCase() : null;
  }

  return null;
}

/**
 * El `organizationId` interno que corresponde a un identificador externo.
 *
 * ── Contrato ─────────────────────────────────────────────────────────────────
 *
 * Entra: un proveedor y un identificador externo, los dos `unknown` porque
 * vienen de fuera y no se les presupone nada.
 *
 * Sale: el `organizationId` interno, o `null`.
 *
 * **Un solo `null` para todos los casos**, y es deliberado: no existe, está
 * inactiva, el proveedor no está admitido o el identificador está mal formado
 * devuelven exactamente lo mismo. Quien recibe la respuesta no puede distinguir
 * "esa organización no existe" de "existe pero no está integrada", que es la
 * información que un 404 genérico tampoco debe dar.
 *
 * **No devuelve la fila.** Ni `activa`, ni `creadaEn`, ni el proveedor. Lo
 * único que sale de aquí es el identificador que hace falta para abrir un
 * contexto; todo lo demás sería superficie que alguien acabaría usando.
 *
 * **No admite un `organizationId` interno como entrada.** No hay parámetro para
 * ello, ni sobrecarga, ni atajo: la única forma de obtener uno es resolverlo.
 */
export async function resolverOrganizacion(
  proveedor: unknown,
  externalOrgId: unknown,
): Promise<string | null> {
  if (!esProveedor(proveedor)) return null;

  const externalId = normalizarExterno(proveedor, externalOrgId);
  if (externalId === null) return null;

  const fila = await prisma.organizacionExterna.findUnique({
    where: { proveedor_externalId: { proveedor, externalId } },
    // Se selecciona SOLO lo que hace falta decidir y devolver. Traer la fila
    // entera invitaría a que alguien, algún día, devolviera más.
    select: { organizationId: true, activa: true },
  });

  if (!fila || !fila.activa) return null;

  // La organización en sí también tiene que estar activa. Sin esta
  // comprobación, desactivar una organización no cortaría el acceso desde
  // fuera: seguiría resolviendo y el contexto se abriría igual.
  const organizacion = await prisma.organizacion.findUnique({
    where: { id: fila.organizationId },
    select: { activa: true },
  });
  if (!organizacion || !organizacion.activa) return null;

  return fila.organizationId;
}

// ── Alta administrativa ──────────────────────────────────────────────────────

/** Lo que pudo pasar al intentar vincular. */
export type ResultadoVinculo =
  | "creado"
  | "ya_existente"
  | "reactivado"
  | "rechazado";

export interface Vinculo {
  resultado: ResultadoVinculo;
  /** Por qué se rechazó, en texto para una persona. Vacío si no se rechazó. */
  motivo?: string;
}

/**
 * Crea —o reactiva— una correspondencia.
 *
 * ── Por qué esto es una función y no una ruta ────────────────────────────────
 *
 * Porque decide quién ve los datos de quién. Un endpoint para crear
 * correspondencias sería una vía HTTP para cambiar el aislamiento entre
 * clientes, y el proyecto ya tomó esta misma decisión con los límites
 * operativos: «una política que se puede cambiar por la misma vía que se
 * ejecuta no es una política».
 *
 * ── Por qué el núcleo está separado del CLI ──────────────────────────────────
 *
 * El CLI (`scripts/vincular-organizacion.ts`) comprueba con `assertLocalDb`
 * contra qué base puede escribir, y esa lista —ensayo, copias efímeras y demo—
 * NO incluye la base de pruebas, con razón: es el guardián de las escrituras
 * administrativas sobre bases reales.
 *
 * Separar el núcleo permite probarlo contra `_test` sin aflojar ese guardián ni
 * inventarle una excepción. Es el mismo patrón que `db-guard.ts` documenta para
 * sí mismo: recibir los datos por parámetro en vez de leer el entorno.
 */
export async function vincularOrganizacion(entrada: {
  proveedor: unknown;
  externalOrgId: unknown;
  organizationId: unknown;
  confirmado: boolean;
}): Promise<Vinculo> {
  if (!entrada.confirmado) {
    return {
      resultado: "rechazado",
      motivo: "falta --confirmar-vinculo: vincular decide quién ve qué datos",
    };
  }
  if (!esProveedor(entrada.proveedor)) {
    return {
      resultado: "rechazado",
      motivo: `proveedor no admitido (solo: ${PROVEEDORES.join(", ")})`,
    };
  }
  const externalId = normalizarExterno(entrada.proveedor, entrada.externalOrgId);
  if (externalId === null) {
    return { resultado: "rechazado", motivo: "external-org-id no es un uuid válido" };
  }
  if (typeof entrada.organizationId !== "string" || !entrada.organizationId.trim()) {
    return { resultado: "rechazado", motivo: "falta --organizacion" };
  }
  const organizationId = entrada.organizationId.trim();
  const proveedor = entrada.proveedor;

  // La organización interna tiene que existir ANTES de escribir. La clave
  // foránea también lo impediría, pero un mensaje que dice "esa organización no
  // existe" es mucho más útil que una violación de restricción.
  const organizacion = await prisma.organizacion.findUnique({
    where: { id: organizationId },
    select: { id: true },
  });
  if (!organizacion) {
    return { resultado: "rechazado", motivo: "la organización interna no existe" };
  }

  const ya = await prisma.organizacionExterna.findUnique({
    where: { proveedor_externalId: { proveedor, externalId } },
    select: { organizationId: true, activa: true },
  });

  if (ya) {
    // Reasignar un identificador externo a otra organización interna es la
    // operación más peligrosa que existe aquí: el mismo inquilino de Plataforma
    // pasaría a ver los datos de otro cliente. No se hace por error ni de
    // pasada; exige borrar el vínculo a mano y volver a crearlo.
    if (ya.organizationId !== organizationId) {
      return {
        resultado: "rechazado",
        motivo:
          "ese identificador externo ya apunta a OTRA organización interna. " +
          "Reasignarlo cambiaría de golpe qué datos ve ese inquilino: hazlo a mano.",
      };
    }
    if (ya.activa) return { resultado: "ya_existente" };
    await prisma.organizacionExterna.update({
      where: { proveedor_externalId: { proveedor, externalId } },
      data: { activa: true },
    });
    return { resultado: "reactivado" };
  }

  // Una organización interna, una externa. Lo impide además la base, pero se
  // comprueba aquí para poder explicar por qué.
  const ocupada = await prisma.organizacionExterna.findUnique({
    where: { organizationId },
    select: { proveedor: true },
  });
  if (ocupada) {
    return {
      resultado: "rechazado",
      motivo:
        "esa organización interna ya está vinculada a otro identificador externo. " +
        "Dos externas sobre la misma interna harían que dos inquilinos vieran los " +
        "mismos datos.",
    };
  }

  await prisma.organizacionExterna.create({
    data: { proveedor, externalId, organizationId },
  });
  return { resultado: "creado" };
}

/**
 * Oculta la mayor parte de un identificador externo para poder escribirlo.
 *
 * No es un secreto —es un uuid— pero sí es el nombre con el que un cliente
 * concreto aparece en otro sistema. En una salida de consola, en un log o en
 * una captura de pantalla, entero no aporta nada que los ocho primeros
 * caracteres no basten para reconocer.
 */
export function redactarExterno(externalId: string): string {
  if (externalId.length <= 8) return "********";
  return `${externalId.slice(0, 8)}…`;
}
