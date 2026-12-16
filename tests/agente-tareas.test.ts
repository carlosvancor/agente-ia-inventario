import { afterEach, describe, expect, it } from "vitest";
import type { Response } from "express";
import {
  crearTarea,
  tareaDe,
  completar,
  fallar,
  cancelar,
  vistaDe,
  sigueViva,
  tareasVivas,
  olvidarTareas,
} from "../src/agent/tareas";
import {
  plantillaSimularTraslados,
  plantillaSimularReposicion,
  plantillaPendientes,
  plantillaAuditoria,
  plantillaExplicarRecomendacion,
  plantillaPrioridades,
  plantillaPara,
} from "../src/agent/plantillas";
import { PRESUPUESTO, SALIDA_POR_TIPO } from "../src/agent/config";
import { presupuestoDe } from "../src/agent/orquestador";
import { estadoTareaAgente, cancelarTareaAgente } from "../src/controllers/agente.controller";
import type { AuthRequest } from "../src/middlewares/auth.middleware";
import { AppError } from "../src/utils/errors";

// Lo que se verifica aquí: que una consulta larga no se pierda, que nadie lea
// la de otro, y que las plantillas no inventen ni una cifra.

afterEach(olvidarTareas);

const ANA = "ana@ejemplo.invalid";
const LUIS = "luis@ejemplo.invalid";

async function correr(
  handler: (req: AuthRequest, res: Response, next: (e?: unknown) => void) => unknown,
  req: Partial<AuthRequest>,
) {
  const capturado: { cuerpo: any } = { cuerpo: null };
  const res = { json(b: unknown) { capturado.cuerpo = b; return this; } } as unknown as Response;
  let error: unknown = null;
  await handler(req as AuthRequest, res, (e?: unknown) => { error = e ?? null; });
  return { error: error as AppError | null, cuerpo: capturado.cuerpo };
}

describe("ciclo de vida de una consulta larga", () => {
  it("nace PREPARANDO con un identificador que nadie puede adivinar", () => {
    const t = crearTarea(ANA, "sesion-1");
    expect(t.estado).toBe("PREPARANDO");
    expect(t.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("guarda el resultado y deja de estar viva", () => {
    const t = crearTarea(ANA, "s");
    completar(t.id, "Se harían 8 traslados.", ["simular_traslados"]);
    const v = vistaDe(tareaDe(t.id, ANA)!);
    expect(v.estado).toBe("COMPLETADA");
    expect(v.respuesta).toBe("Se harían 8 traslados.");
    expect(sigueViva(t.id)).toBe(false);
  });

  it("un fallo se guarda con un mensaje que se le puede enseñar a cualquiera", () => {
    const t = crearTarea(ANA, "s");
    fallar(t.id, "El modelo tardó demasiado en responder.");
    const v = vistaDe(tareaDe(t.id, ANA)!);
    expect(v.estado).toBe("FALLIDA");
    expect(v.error).not.toMatch(/Bearer|eyJ|127\.0\.0\.1|11434|postgres/i);
  });

  it("cancelar aborta de verdad, que es lo que libera la CPU", () => {
    const t = crearTarea(ANA, "s");
    expect(t.abortar!.signal.aborted).toBe(false);
    cancelar(t.id, ANA);
    expect(t.abortar!.signal.aborted).toBe(true);
    expect(sigueViva(t.id)).toBe(false);
  });

  it("cancelar es idempotente", () => {
    const t = crearTarea(ANA, "s");
    expect(cancelar(t.id, ANA)).toBe("CANCELADA");
    expect(cancelar(t.id, ANA)).toBe("CANCELADA");
  });

  it("cancelar algo ya terminado no lo deshace", () => {
    // Deshacerlo sería mentir sobre lo que pasó.
    const t = crearTarea(ANA, "s");
    completar(t.id, "listo", []);
    expect(cancelar(t.id, ANA)).toBe("COMPLETADA");
    expect(tareaDe(t.id, ANA)!.respuesta).toBe("listo");
  });

  it("un resultado que llega después de cancelar se descarta", () => {
    // El usuario dijo que ya no le interesaba; sobrescribirlo con una respuesta
    // tardía sería ignorarle.
    const t = crearTarea(ANA, "s");
    cancelar(t.id, ANA);
    completar(t.id, "respuesta tardía", ["simular_traslados"]);
    expect(tareaDe(t.id, ANA)!.estado).toBe("CANCELADA");
    expect(tareaDe(t.id, ANA)!.respuesta).toBeUndefined();
  });

  it("no acumula tareas sin fin", () => {
    for (let i = 0; i < PRESUPUESTO.maxTareas + 20; i++) crearTarea(ANA, "s");
    expect(tareasVivas()).toBeLessThanOrEqual(PRESUPUESTO.maxTareas);
  });
});

describe("una tarea es de quien la creó", () => {
  it("otra persona no la encuentra", () => {
    const t = crearTarea(ANA, "s");
    expect(tareaDe(t.id, ANA)).not.toBeNull();
    expect(tareaDe(t.id, LUIS)).toBeNull();
  });

  it("otra persona recibe 404, no 403", async () => {
    // Un 403 confirmaría que la tarea existe, y el identificador viaja en una
    // URL que acaba en historiales y registros.
    const t = crearTarea(ANA, "s");
    const ajena = await correr(estadoTareaAgente, {
      user: { userId: 2, email: LUIS, rol: "AGENTE", sucursalId: null , organizationId: "org-pruebas"},
      params: { id: t.id },
    });
    const inexistente = await correr(estadoTareaAgente, {
      user: { userId: 2, email: LUIS, rol: "AGENTE", sucursalId: null , organizationId: "org-pruebas"},
      params: { id: "00000000-0000-0000-0000-000000000000" },
    });
    expect(ajena.error!.statusCode).toBe(404);
    expect(inexistente.error!.statusCode).toBe(404);
    expect(ajena.error!.message).toBe(inexistente.error!.message);
  });

  it("otra persona tampoco puede cancelarla", async () => {
    const t = crearTarea(ANA, "s");
    const r = await correr(cancelarTareaAgente, {
      user: { userId: 2, email: LUIS, rol: "AGENTE", sucursalId: null , organizationId: "org-pruebas"},
      params: { id: t.id },
    });
    expect(r.error!.statusCode).toBe(404);
    expect(tareaDe(t.id, ANA)!.estado).toBe("PREPARANDO");
  });

  it("sin sesión no se puede consultar nada", async () => {
    const t = crearTarea(ANA, "s");
    const r = await correr(estadoTareaAgente, { params: { id: t.id } });
    expect(r.error!.statusCode).toBe(401);
  });

  it("la vista no expone campos internos", () => {
    const t = crearTarea(ANA, "s");
    completar(t.id, "hecho", []);
    const v = vistaDe(tareaDe(t.id, ANA)!) as Record<string, unknown>;
    // Ni el dueño ni el AbortController salen al exterior.
    expect(v.duenio).toBeUndefined();
    expect(v.abortar).toBeUndefined();
  });
});

describe("plantillas: escriben sin modelo y sin inventar", () => {
  it("simulación de traslados dice que no se movió nada", () => {
    const t = plantillaSimularTraslados({
      trasladosQueSeHarian: 8, unidades: 306, valorEstimado: 91245,
      requeririanAprobacion: 2, omitidos: 1, advertencias: ["tope de corrida"],
    })!;
    expect(t).toMatch(/no se movió inventario/i);
    expect(t).toContain("8 traslados");
    expect(t).toContain("306 unidades");
    expect(t).toMatch(/2 necesitarían aprobación/);
    expect(t).toMatch(/ADMIN/);
  });

  it("simulación de compras dice que no se creó ninguna orden", () => {
    const t = plantillaSimularReposicion({
      ordenesQueSeCrearian: 2, unidades: 17, valorEstimado: 4694, omitidas: 0,
    })!;
    expect(t).toMatch(/no se creó ninguna orden de compra/i);
    expect(t).toContain("2 órdenes");
  });

  it("el caso de cero se dice tal cual, no se disfraza", () => {
    expect(plantillaSimularTraslados({ trasladosQueSeHarian: 0 })).toMatch(/ningún traslado/i);
    expect(plantillaSimularReposicion({ ordenesQueSeCrearian: 0 })).toMatch(/ninguna orden/i);
    expect(plantillaPendientes({ total: 0 })).toMatch(/ningún traslado/i);
    expect(plantillaAuditoria({ total: 0 })).toMatch(/ninguna corrida/i);
  });

  it("pendientes deja claro que solo un ADMIN aprueba", () => {
    const t = plantillaPendientes({
      total: 3,
      pendientes: [{ id: 7, cantidad: 85, valorEstimado: 12_000_000 }],
    })!;
    expect(t).toMatch(/ADMIN/);
    expect(t).toMatch(/no puedo aprobarlos/i);
    expect(t).toContain("#7");
  });

  it("auditoría resume sin exponer quién lanzó cada corrida", () => {
    const t = plantillaAuditoria({
      total: 5,
      corridas: [
        { modo: "SIMULACION", estado: "EXITOSO", valor: 0 },
        { modo: "REAL", estado: "EXITOSO", valor: 45_000 },
      ],
    })!;
    expect(t).toContain("5 corridas");
    expect(t).not.toMatch(/@|actorEmail/);
  });

  it("no inventa cuando falta un dato: devuelve null y decide el modelo", () => {
    // Media explicación es peor que pedir una aclaración.
    expect(plantillaSimularTraslados({})).toBeNull();
    expect(plantillaSimularTraslados("no es un objeto")).toBeNull();
    expect(plantillaExplicarRecomendacion([{ causa: "hay poco stock" }])).toBeNull();
    expect(plantillaExplicarRecomendacion([])).toBeNull();
  });

  it("la explicación solo sale con las cuatro piezas completas", () => {
    const t = plantillaExplicarRecomendacion([
      {
        causa: "SKU-1 tiene 2 unidades y vende 3 al día.",
        accion: "Trasladar 40 unidades desde la sede vecina.",
        siNoSeActua: "Se pierden ventas durante una semana.",
        impacto: 250_000,
        confianza: "ALTA",
      },
    ])!;
    expect(t).toMatch(/Situación/);
    expect(t).toMatch(/Acción sugerida/);
    expect(t).toMatch(/Si no se hace/);
    expect(t).toMatch(/Siguiente paso seguro/);
    // Solo cifras que venían en los datos.
    expect(t).toContain("250.000");
  });

  it("las prioridades ceden al modelo cuando hay demasiada variedad", () => {
    const muchosTipos = [
      { tipo: "TRASLADO", accion: "a", impacto: 1 },
      { tipo: "REPOSICION", accion: "b", impacto: 2 },
      { tipo: "LIQUIDAR_STOCK", accion: "c", impacto: 3 },
      { tipo: "REVISION_PRECIO", accion: "d", impacto: 4 },
    ];
    // Sintetizar cuatro cosas distintas en prosa es lo que un modelo hace mejor.
    expect(plantillaPrioridades(muchosTipos)).toBeNull();
    const pocos = [{ tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 }];
    expect(plantillaPrioridades(pocos)).toMatch(/empezaría por/i);
  });

  /**
   * El plural de "acción" es "acciones": pierde la tilde.
   *
   * La plantilla lo construía pegando "es" a la palabra acentuada, así que
   * escribía "acciónes" y eso salía tal cual por el Agente. Se vio en la demo
   * recién migrada, en la respuesta a "¿Qué debo priorizar hoy?".
   *
   * En español la sufijación de plurales solo vale para palabras llanas
   * terminadas en consonante; con tilde falla siempre. Por eso ahora se
   * escriben las dos formas enteras, y esto lo vigila.
   */
  it("escribe el plural de la palabra con tilde sin erratas", () => {
    // El Bloque R2 cambió la palabra que se pluraliza: antes era "acción" y
    // ahora "recomendación". El descuido que esto vigila es el mismo -- pegarle
    // un sufijo a una palabra con tilde-- y sigue mereciendo su prueba.
    const tres = [
      { tipo: "TRASLADO", accion: "a", impacto: 3 },
      { tipo: "TRASLADO", accion: "b", impacto: 2 },
      { tipo: "TRASLADO", accion: "c", impacto: 1 },
    ];
    const texto = plantillaPrioridades(tres);
    expect(texto).toContain("3 recomendaciones");
    expect(texto).not.toContain("recomendaciónes");
    expect(texto).not.toContain("acciónes");
  });

  // ── Por qué cambió la redacción (Bloque R2) ───────────────────────────────
  //
  // "Hay N acciones propuestas" salía de `lista.length`, que era el tamaño de
  // una PÁGINA de diez ya recortada por un filtro. Con cuarenta recomendaciones
  // abiertas la frase decía cuatro. Ahora se dicen las dos cifras, y cuando el
  // total no se sabe NO se inventa.

  it("en singular no pluraliza nada", () => {
    const uno = { total: 1, mostradas: 1, partial: false,
      data: [{ tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 }] };
    const texto = plantillaPrioridades(uno);
    expect(texto).toContain("Hay 1 recomendación abierta.");
    expect(texto).not.toContain("recomendaciones");
    // El adjetivo también concuerda: antes decía "1 recomendación abiertas".
    expect(texto).not.toContain("abiertas");
  });

  // ── Concordancia en singular (Bloque R4) ─────────────────────────────────
  //
  // El R2 concordaba el sustantivo y dejaba fijos en plural el adjetivo y el
  // verbo. Con exactamente una fila salían tres frases mal: "Hay 1
  // recomendación abiertas", "se muestran 1" y "se muestran 1 recomendación".
  // Las cifras y la privacidad nunca estuvieron afectadas; solo la gramática.
  //
  // Estas pruebas fijan las dos formas, no una: una concordancia que solo se
  // comprueba en plural es la que dejó pasar el fallo.

  const unaInv = [{ tipo: "REPOSICION", accion: "Reponer SKU-1", impacto: 9000 }];

  it("R4-A. total 1 y una fila: 'Hay 1 recomendación abierta.'", () => {
    const texto = plantillaPrioridades({ total: 1, mostradas: 1, partial: false, data: unaInv })!;
    expect(texto).toContain("Hay 1 recomendación abierta.");
    expect(texto).not.toContain("abiertas");
    expect(texto).not.toContain("se muestran");
  });

  it("R4-B. total > 1 y una fila: 'se muestra 1', no 'se muestran 1'", () => {
    const texto = plantillaPrioridades({ total: 5, mostradas: 1, partial: true, data: unaInv })!;
    expect(texto).toContain("Hay 5 recomendaciones abiertas; se muestra 1.");
    expect(texto).not.toContain("se muestran 1");
  });

  it("R4-C. total desconocido y una fila: 'se muestra 1 recomendación'", () => {
    const texto = plantillaPrioridades({ total: null, mostradas: 1, partial: null, data: unaInv })!;
    expect(texto).toContain("En los resultados disponibles se muestra 1 recomendación.");
    expect(texto).not.toContain("se muestran");
  });

  it("R4-D. el plural sigue intacto donde ya estaba bien", () => {
    const dos = [...unaInv, { tipo: "TRASLADO", accion: "Trasladar 40", impacto: 800 }];
    expect(plantillaPrioridades({ total: 40, mostradas: 2, partial: true, data: dos })!)
      .toContain("Hay 40 recomendaciones abiertas; se muestran 2.");
    expect(plantillaPrioridades({ total: 2, mostradas: 2, partial: false, data: dos })!)
      .toContain("Hay 2 recomendaciones abiertas.");
    expect(plantillaPrioridades({ total: null, mostradas: 2, partial: null, data: dos })!)
      .toContain("se muestran 2 recomendaciones.");
  });

  it("R4-E. cero filas: las tres variantes de total concuerdan", () => {
    // total 0
    expect(plantillaPrioridades({ total: 0, mostradas: 0, partial: false, data: [] }))
      .toBe("No hay recomendaciones abiertas para los filtros consultados.");
    // total positivo en SINGULAR: la misma frase del caso A, su segunda
    // ocurrencia. Es donde el desliz sobrevivía al arreglo de `encabezado`.
    const uno = plantillaPrioridades({ total: 1, mostradas: 0, partial: true, data: [] })!;
    expect(uno).toContain("Hay 1 recomendación abierta, pero esta consulta no devolvió ninguna fila.");
    expect(uno).not.toContain("abiertas");
    // total positivo en plural
    expect(plantillaPrioridades({ total: 40, mostradas: 0, partial: true, data: [] })!)
      .toContain("Hay 40 recomendaciones abiertas, pero esta consulta no devolvió ninguna fila.");
    // total desconocido
    expect(plantillaPrioridades({ total: null, mostradas: 0, partial: null, data: [] })!)
      .toContain("No recibí resultados suficientes para concluir");
  });

  it("R4-F. una sola fila de reactivación concuerda en toda la frase", () => {
    const texto = plantillaPrioridades({
      total: 1, mostradas: 1, partial: false, data: [{ tipo: "REACTIVAR_CLIENTE" }],
    })!;
    expect(texto).toContain("Hay 1 recomendación abierta.");
    expect(texto).toContain("Una de las recomendaciones recibidas es de reactivación");
    expect(texto).not.toContain("abiertas");
    // Y sigue sin inventar nada de lo que no recibió.
    expect(texto).not.toMatch(/\$/);
    expect(texto).not.toContain("empezaría por");
  });

  it("A. total conocido y página parcial: dice cuántas hay Y cuántas muestra", () => {
    const texto = plantillaPrioridades({
      total: 40, mostradas: 2, partial: true,
      data: [
        { tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 },
        { tipo: "REPOSICION", accion: "Reponer SKU-1", impacto: 90 },
      ],
    })!;
    expect(texto).toContain("Hay 40 recomendaciones abiertas");
    expect(texto).toContain("se muestran 2");
    // La priorización se refiere a lo RECIBIDO, no a la colección entera.
    expect(texto).toContain("Entre las recibidas");
    expect(texto).not.toMatch(/Hay 2 (recomendaciones|acciones)/);
  });

  it("B. total desconocido: no afirma cuántas existen", () => {
    const texto = plantillaPrioridades({
      total: null, mostradas: 2, partial: null,
      data: [
        { tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 },
        { tipo: "REPOSICION", accion: "Reponer SKU-1", impacto: 90 },
      ],
    })!;
    expect(texto).toContain("En los resultados disponibles se muestran 2 recomendaciones");
    expect(texto).not.toContain("abiertas;");
    expect(texto).not.toMatch(/Hay \d+ recomendaciones abiertas/);
  });

  it("B2. un array antiguo es una muestra de total DESCONOCIDO", () => {
    // Compatibilidad, sin convertir su longitud en un total.
    const texto = plantillaPrioridades([
      { tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 },
    ])!;
    expect(texto).toContain("En los resultados disponibles se muestra 1 recomendación.");
    expect(texto).not.toContain("se muestran 1");
    expect(texto).not.toMatch(/Hay \d+ recomendaciones abiertas/);
  });

  it("C. cero filas y total cero: puede decir que no hay", () => {
    const texto = plantillaPrioridades({ total: 0, mostradas: 0, partial: false, data: [] })!;
    expect(texto).toBe("No hay recomendaciones abiertas para los filtros consultados.");
  });

  it("D. cero filas y total POSITIVO: no dice que no hay ninguna", () => {
    const texto = plantillaPrioridades({ total: 40, mostradas: 0, partial: true, data: [] })!;
    expect(texto).toContain("Hay 40 recomendaciones abiertas");
    expect(texto).toContain("no devolvió ninguna fila");
    expect(texto).not.toContain("No hay ninguna acción pendiente");
    expect(texto).not.toMatch(/^No hay/);
  });

  it("D2. cero filas y total DESCONOCIDO: no concluye que no existan", () => {
    const texto = plantillaPrioridades({ total: null, mostradas: 0, partial: null, data: [] })!;
    expect(texto).toContain("No recibí resultados suficientes para concluir");
    expect(texto).not.toContain("No hay ninguna acción pendiente");
  });

  it("solo filas de reactivación: no las convierte en 'no hay nada'", () => {
    // El caso que antes llegaba como lista VACÍA y contestaba "No hay ninguna
    // acción pendiente" con decenas de recomendaciones de inventario detrás.
    const texto = plantillaPrioridades({
      total: 40, mostradas: 3, partial: true,
      data: [
        { tipo: "REACTIVAR_CLIENTE" },
        { tipo: "REACTIVAR_CLIENTE" },
        { tipo: "REACTIVAR_CLIENTE" },
      ],
    })!;
    expect(texto).toContain("Hay 40 recomendaciones abiertas");
    expect(texto).toContain("se muestran 3");
    expect(texto).toContain("3 de las recomendaciones recibidas son de reactivación de clientes");
    expect(texto).toContain("no se muestran en este asistente");
    expect(texto).not.toContain("No hay ninguna acción pendiente");
    // Y no inventa nada de lo que no recibió.
    expect(texto).not.toMatch(/\$/);
    expect(texto).not.toContain("empezaría por");
  });

  it("página mixta: conserva las dos clases y no presenta la selección como el total", () => {
    const texto = plantillaPrioridades({
      total: 40, mostradas: 4, partial: true,
      data: [
        { tipo: "REACTIVAR_CLIENTE" },
        { tipo: "REACTIVAR_CLIENTE" },
        { tipo: "TRASLADO", accion: "Trasladar 40 unidades", impacto: 100 },
        { tipo: "REPOSICION", accion: "Reponer SKU-1", impacto: 90 },
      ],
    })!;
    expect(texto).toContain("Hay 40 recomendaciones abiertas");
    expect(texto).toContain("se muestran 4");
    expect(texto).toContain("2 de las recomendaciones recibidas son de reactivación");
    expect(texto).toContain("Entre las recomendaciones de inventario recibidas");
    expect(texto).toContain("Trasladar 40 unidades");
    // Nada de conteos por tipo fuera de la muestra.
    expect(texto).not.toMatch(/\d+ de inventario en total/);
  });

  it("explicar: 'mostradas' y 'existentes' no se confunden", () => {
    const texto = plantillaExplicarRecomendacion({
      total: 40, mostradas: 3, partial: true,
      data: [
        { tipo: "TRASLADO", accion: "Trasladar 40", causa: "Falta stock.",
          siNoSeActua: "Se pierden ventas.", impacto: 1000 },
        { tipo: "REPOSICION", accion: "Reponer", causa: "c", siNoSeActua: "s" },
        { tipo: "REACTIVAR_CLIENTE" },
      ],
    })!;
    expect(texto).toContain("Se muestran 2 propuestas más");
    expect(texto).toContain("de 39 abiertas en total");
  });

  it("explicar: una fila de reactivación no se puede explicar, cede al modelo", () => {
    expect(
      plantillaExplicarRecomendacion({
        total: 5, mostradas: 1, partial: true, data: [{ tipo: "REACTIVAR_CLIENTE" }],
      }),
    ).toBeNull();
  });

  it("el enrutado distingue explicar de priorizar", () => {
    const datos = [
      { tipo: "TRASLADO", accion: "Trasladar 40 unidades", causa: "Falta stock.",
        siNoSeActua: "Se pierden ventas.", impacto: 1000 },
    ];
    expect(plantillaPara("consultar_recomendaciones", datos, "¿por qué recomiendas eso?"))
      .toMatch(/Situación/);
    expect(plantillaPara("consultar_recomendaciones", datos, "¿qué debo priorizar hoy?"))
      .toMatch(/empezaría por/i);
    // Las dos siguen respondiendo SIN modelo: devuelven texto, no null.
    expect(plantillaPara("consultar_recomendaciones", datos, "¿por qué recomiendas eso?"))
      .not.toBeNull();
  });

  it("una herramienta sin plantilla cede al modelo", () => {
    expect(plantillaPara("consultar_stock", { sku: "X" }, "cuánto stock hay")).toBeNull();
    expect(plantillaPara("buscar_producto", [], "martillo")).toBeNull();
  });
});

describe("presupuesto adaptativo", () => {
  it("nunca supera el tope acordado", () => {
    for (const v of Object.values(SALIDA_POR_TIPO)) {
      expect(v).toBeLessThanOrEqual(180);
    }
  });

  it("una consulta simple gasta menos que una explicación", () => {
    // Cada token es un séptimo de segundo de espera en este equipo.
    expect(SALIDA_POR_TIPO.simple).toBeLessThan(SALIDA_POR_TIPO.explicacion);
    expect(SALIDA_POR_TIPO.explicacion).toBeLessThanOrEqual(SALIDA_POR_TIPO.complejo);
  });

  it("está congelado", () => {
    expect(Object.isFrozen(SALIDA_POR_TIPO)).toBe(true);
  });

  it("los umbrales de tarea son los acordados", () => {
    expect(PRESUPUESTO.umbralAsincronoMs).toBe(12_000);
    expect(PRESUPUESTO.ttlTareaMs).toBe(10 * 60_000);
    // `keepAlive` fuera: no existe desde la migracion a llama.cpp.
  });

  // Medido en ensayo: un turno que necesita el modelo con este descargado tarda
  // unos 75 s. Con el tope puesto ahi mismo fallaba la mitad de las veces, asi
  // que tiene que quedar holgura por encima del caso peor.
  it("el turno tiene holgura sobre el arranque en frio medido", () => {
    const PEOR_CASO_FRIO_MS = 75_000;
    expect(PRESUPUESTO.timeoutTurnoMs).toBeGreaterThan(PEOR_CASO_FRIO_MS * 1.5);
  });

  it("el umbral asincrono es muy anterior al tope del turno", () => {
    expect(PRESUPUESTO.umbralAsincronoMs).toBeLessThan(PRESUPUESTO.timeoutTurnoMs / 4);
  });
});

/**
 * El presupuesto de salida se elige por la forma de la pregunta.
 *
 * Estas pruebas existen porque la primera versión no funcionaba: llevaba
 * `\b` a los dos lados de cada alternativa, y eso mata dos casos distintos —la
 * palabra acentuada ("por qué") y el prefijo ("cuánt" dentro de "cuántos")—.
 * Las tres alternativas afectadas caían al presupuesto más caro, que es
 * justo lo contrario de lo que este ajuste persigue. Con acento y sin acento
 * tienen que dar el mismo resultado.
 */
describe("presupuestoDe", () => {
  const explicativas = [
    "por qué recomiendas eso",
    "por que recomiendas eso",
    "explícame la recomendación",
    "qué alternativas hay",
    "compara las dos sucursales",
  ];
  for (const q of explicativas) {
    it(`da presupuesto de explicación a "${q}"`, () => {
      expect(presupuestoDe(q)).toBe(SALIDA_POR_TIPO.explicacion);
    });
  }

  const simples = [
    "cuántos productos hay",
    "cuantos productos hay",
    "dónde hay más stock",
    "cuál es el total",
    "resumen de alertas",
  ];
  for (const q of simples) {
    it(`da presupuesto simple a "${q}"`, () => {
      expect(presupuestoDe(q)).toBe(SALIDA_POR_TIPO.simple);
    });
  }

  it("lo que no encaja en ningún molde se lleva el presupuesto completo", () => {
    expect(presupuestoDe("prepara un plan de reposición para la semana")).toBe(
      SALIDA_POR_TIPO.complejo,
    );
  });

  it("el presupuesto más caro nunca supera el tope global", () => {
    expect(SALIDA_POR_TIPO.complejo).toBeLessThanOrEqual(PRESUPUESTO.salidaTokens);
  });
});
