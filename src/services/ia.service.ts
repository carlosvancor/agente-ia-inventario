/**
 * OBSOLETO — sustituido por `src/agent/` (Agente Inventario v1, local).
 *
 * ── Por qué se conserva y por qué no se usa ──────────────────────────────────
 *
 * Este servicio llamaba a un proveedor de IA en la nube. Dejó de usarse por dos
 * razones, en este orden: la clave del proveedor no está configurada, así que
 * no funcionaba; y el diseño acordado es que el agente corra en local, sin que
 * los datos de inventario salgan de la máquina.
 *
 * Ningún módulo lo importa y ninguna ruta lo alcanza. Se deja en el árbol —en
 * vez de borrarlo— porque sus cuatro herramientas documentan qué preguntas se
 * consideraron útiles en la primera versión, y eso ahorra rehacer el análisis
 * si mañana se replantea el catálogo.
 *
 * NO reactivarlo sin decidir antes qué datos salen de la máquina y bajo qué
 * acuerdo. El agente vigente es `src/agent/orquestador.ts`.
 */

import { AppError } from "../utils/errors";
import {
  searchProducts,
  findProductBySku,
  getProductosBajoStock,
  getResumenVentasHoy,
} from "./inventory.service";

const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-haiku-4-5-20251001";
const TIMEOUT_MS = 15_000;

// Skills de prioridad alta (function calling). Cada uno consulta SOLO lo
// necesario → menos datos enviados a la IA, menos tokens y cada llamada es
// auditable. TODO IA: skills de prioridad media (CRM: top_clientes /
// ventas_de_cliente; Compras: ordenes_pendientes; Reportes: rotacion /
// stock_valorizado).
const TOOLS = [
  {
    name: "consultar_stock",
    description: "Stock actual de un producto por sucursal a partir de su SKU.",
    input_schema: {
      type: "object",
      properties: { sku: { type: "string" }, sucursalId: { type: "number" } },
      required: ["sku"],
    },
  },
  {
    name: "buscar_productos",
    description:
      "Busca productos por texto en el nombre. Devuelve una lista corta.",
    input_schema: {
      type: "object",
      properties: { texto: { type: "string" }, limite: { type: "number" } },
      required: ["texto"],
    },
  },
  {
    name: "productos_bajo_stock",
    description:
      "Productos cuyo stock está por debajo de un umbral (para alertas de reposición).",
    input_schema: {
      type: "object",
      properties: {
        umbral: { type: "number" },
        sucursalId: { type: "number" },
      },
      required: ["umbral"],
    },
  },
  {
    name: "resumen_ventas_hoy",
    description:
      "Resumen de ventas del día: cantidad, unidades, monto y ticket promedio.",
    input_schema: {
      type: "object",
      properties: { sucursalId: { type: "number" } },
    },
  },
];

interface ClaudeBlock {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
}
interface ClaudeResponse {
  stop_reason?: string;
  content?: ClaudeBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

const ejecutarSkill = async (name: string, input: Record<string, unknown>) => {
  const sucursalId = input.sucursalId ? Number(input.sucursalId) : undefined;
  switch (name) {
    case "consultar_stock": {
      const p = await findProductBySku(String(input.sku));
      const stocks = p.stocks
        .filter((s) => !sucursalId || s.sucursalId === sucursalId)
        .map((s) => ({
          sucursal: s.sucursal.nombre,
          codigo: s.sucursal.codigo,
          cantidad: s.cantidad,
        }));
      return {
        sku: p.sku,
        nombre: p.nombre,
        precio: p.precio,
        porSucursal: stocks,
      };
    }
    case "buscar_productos": {
      const limite = Math.min(10, Math.max(1, Number(input.limite) || 5));
      const { productos } = await searchProducts({
        buscar: String(input.texto || ""),
        pagina: 1,
        limite,
      });
      return productos.map((p) => ({
        sku: p.sku,
        nombre: p.nombre,
        precio: p.precio,
        stockTotal: p.stocks.reduce((a, s) => a + s.cantidad, 0),
      }));
    }
    case "productos_bajo_stock":
      return getProductosBajoStock(Number(input.umbral) || 10, sucursalId);
    case "resumen_ventas_hoy":
      return getResumenVentasHoy(sucursalId);
    default:
      return { error: `Skill desconocido: ${name}` };
  }
};

const callClaude = async (body: unknown): Promise<ClaudeResponse> => {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": CLAUDE_API_KEY as string,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok)
      throw new AppError(
        502,
        `El servicio de IA respondió con error (${resp.status})`,
      );
    return (await resp.json()) as ClaudeResponse;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(502, "No se pudo contactar el servicio de IA");
  } finally {
    clearTimeout(t);
  }
};

// Auditoría técnica de IA. NO registra el contenido del prompt (solo su longitud)
// para no guardar PII. TODO: mover a una tabla UsoIA si se requiere histórico.
const registrarUsoIA = (
  usuario: string,
  skills: string[],
  tokensIn: number,
  tokensOut: number,
  promptLen: number,
) => {
  console.log(
    JSON.stringify({
      tipo: "ia_audit",
      ts: new Date().toISOString(),
      usuario,
      skills,
      tokensIn,
      tokensOut,
      promptLen,
    }),
  );
};

const SYSTEM =
  "Eres el Agente de Inventario de Inventario. Responde SOLO sobre inventario, stock por sucursal, " +
  "ventas y clientes. Usa las herramientas disponibles para obtener datos reales antes de " +
  "responder; no inventes cifras. Si el dato no está disponible con las herramientas, dilo con claridad. " +
  "Responde breve, en español y con cifras concretas.";

export const preguntarAgente = async (
  mensaje: string,
  sucursalId?: number,
  usuario = "anon",
) => {
  if (!CLAUDE_API_KEY) {
    throw new AppError(
      503,
      "El Agente IA no está configurado: falta CLAUDE_API_KEY en el servidor.",
    );
  }

  const contexto = sucursalId ? ` (sucursal por defecto: ${sucursalId})` : "";
  const messages: Array<Record<string, unknown>> = [
    { role: "user", content: mensaje + contexto },
  ];
  const skillsUsados: string[] = [];
  let tokensIn = 0;
  let tokensOut = 0;

  // Bucle de tool use: el modelo pide un skill → lo ejecutamos → devolvemos el
  // resultado → responde. Máx 5 rondas como salvaguarda.
  for (let ronda = 0; ronda < 5; ronda++) {
    const data = await callClaude({
      model: CLAUDE_MODEL,
      max_tokens: 600,
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    tokensIn += data.usage?.input_tokens ?? 0;
    tokensOut += data.usage?.output_tokens ?? 0;

    if (data.stop_reason === "tool_use" && Array.isArray(data.content)) {
      messages.push({ role: "assistant", content: data.content });
      const toolResults = [];
      for (const block of data.content) {
        if (block.type === "tool_use" && block.name) {
          skillsUsados.push(block.name);
          let result: unknown;
          try {
            result = await ejecutarSkill(block.name, block.input ?? {});
          } catch (e) {
            result = {
              error:
                e instanceof AppError ? e.message : "Error ejecutando skill",
            };
          }
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: JSON.stringify(result),
          });
        }
      }
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    const texto = Array.isArray(data.content)
      ? data.content
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("")
          .trim()
      : "";
    registrarUsoIA(usuario, skillsUsados, tokensIn, tokensOut, mensaje.length);
    return {
      respuesta: texto || "(sin respuesta)",
      modelo: CLAUDE_MODEL,
      skills: skillsUsados,
    };
  }

  registrarUsoIA(usuario, skillsUsados, tokensIn, tokensOut, mensaje.length);
  return {
    respuesta: "No se pudo completar la consulta (demasiados pasos).",
    modelo: CLAUDE_MODEL,
    skills: skillsUsados,
  };
};
