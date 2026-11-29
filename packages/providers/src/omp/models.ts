import type { ModelInfo, ReasoningEffort } from "@codeden/contracts";
import { DEFAULT_MODEL_ID } from "../util/model";

/** The six CodeDen effort levels, in the order OMP lists thinking levels. */
const EFFORTS: readonly ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

const EFFORT_SET = new Set<string>(EFFORTS);

/** One model row from `omp models --json`; fields are checked before use. */
interface OmpModelJson {
  provider?: unknown;
  id?: unknown;
  selector?: unknown;
  name?: unknown;
  contextWindow?: unknown;
  thinking?: unknown;
  reasoning?: unknown;
}

/**
 * Until OMP has listed its models, one entry that leaves the model to OMP's own role choice.
 * `note` says why the real list is missing when discovery failed.
 */
export function fallbackOmpModels(note?: string): ModelInfo[] {
  const description = "OMP's own configured default model";
  return [
    {
      id: DEFAULT_MODEL_ID,
      label: "Default",
      description: note ? `${description}. ${note}` : description,
      efforts: [],
      isDefault: true,
    },
  ];
}

/** A model id as a readable label when OMP gives no name. */
export function humanizeModelId(id: string): string {
  const words = id.replace(/[_:/ -]+/g, " ").trim();
  return words ? words.replace(/\b\w/g, (c) => c.toUpperCase()) : id;
}

function effortList(model: OmpModelJson): ReasoningEffort[] {
  const thinking = Array.isArray(model.thinking)
    ? model.thinking.filter((value): value is ReasoningEffort => {
        return typeof value === "string" && EFFORT_SET.has(value);
      })
    : [];
  if (thinking.length) return [...new Set(thinking)];
  return model.reasoning === true ? [...EFFORTS] : [];
}

/**
 * OMP's models as CodeDen lists them: `provider/model` selectors, the account's names when it
 * gives them, each model's context window and the thinking levels it supports. Rows without an
 * identity are skipped; duplicate selectors keep the first.
 */
export function parseOmpModels(text: string): ModelInfo[] {
  const parsed: unknown = JSON.parse(text);
  const rows = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) return [];
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const model = raw as OmpModelJson;
    const provider = typeof model.provider === "string" ? model.provider : "";
    const shortId = typeof model.id === "string" ? model.id : "";
    const selector = typeof model.selector === "string" ? model.selector : "";
    const id = selector || (provider && shortId ? `${provider}/${shortId}` : shortId);
    if (!id || id === DEFAULT_MODEL_ID || seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof model.name === "string" && model.name.trim()
        ? model.name.trim()
        : humanizeModelId(shortId || id);
    const contextWindow =
      typeof model.contextWindow === "number" &&
      Number.isInteger(model.contextWindow) &&
      model.contextWindow > 0
        ? model.contextWindow
        : undefined;
    out.push({
      id,
      label,
      ...(provider ? { description: provider } : {}),
      efforts: effortList(model),
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return out;
}
