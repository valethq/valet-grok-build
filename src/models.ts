import type { ModelInfo, ModelOptions } from "@valethq/sdk";
import { EFFORT_ORDER } from "./config";

type Obj = Record<string, unknown>;

const TTL_MS = 10 * 60_000;
const DEFAULT_WINDOW = 256_000;
// spec-gap: grok's model list has no output limit; this is a placeholder for valet's ModelInfo.
const DEFAULT_OUTPUT = 32_000;

const rank = (e: string) => {
  const i = EFFORT_ORDER.indexOf(e);
  return i < 0 ? EFFORT_ORDER.length : i;
};

/** grok's `models` object (`availableModels`) as valet's picker rows. */
export function toModelInfos(models: unknown, image: boolean): ModelInfo[] {
  const list = ((models ?? {}) as Obj).availableModels;
  return (Array.isArray(list) ? (list as Obj[]) : []).flatMap((m): ModelInfo[] => {
    if (typeof m.modelId !== "string") return [];
    const meta = (m._meta ?? {}) as Obj;
    const efforts = (Array.isArray(meta.reasoningEfforts) ? (meta.reasoningEfforts as Obj[]) : [])
      .flatMap((e) => (typeof e.value === "string" ? [e.value] : []))
      .sort((a, b) => rank(a) - rank(b));
    // The effort grok runs when none is picked: the user's configured default, not the catalog's recommendation.
    const current = typeof meta.reasoningEffort === "string" ? meta.reasoningEffort : undefined;
    const reasoning = meta.supportsReasoningEffort === true && efforts.length > 0;
    return [
      {
        id: m.modelId,
        name: typeof m.name === "string" ? m.name : m.modelId,
        contextWindow: typeof meta.totalContextTokens === "number" ? meta.totalContextTokens : DEFAULT_WINDOW,
        maxOutputTokens: DEFAULT_OUTPUT,
        input: image ? ["text", "image"] : ["text"],
        reasoning,
        ...(reasoning ? { efforts } : {}),
        ...(reasoning && current && efforts.includes(current) ? { defaultEffort: current } : {}),
      },
    ];
  });
}

type Option = { value?: unknown; name?: unknown };

export function optionValues(configOptions: unknown, configId: string): string[] {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; options?: Option[] }[]) : []
  ).find((o) => o.id === configId);
  return (opt?.options ?? []).flatMap((o) => (typeof o.value === "string" ? [o.value] : []));
}

export function currentValue(configOptions: unknown, configId: string): string | undefined {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; currentValue?: unknown }[]) : []
  ).find((o) => o.id === configId);
  return typeof opt?.currentValue === "string" ? opt.currentValue : undefined;
}

/** Valet's effort onto grok's `reasoning_effort` option. Unset leaves grok on its configured default. */
export function effortValue(options: ModelOptions, available: string[]): string | undefined {
  return options.effort !== undefined && available.includes(options.effort) ? options.effort : undefined;
}

export function modelLister(source: (force: boolean) => Promise<ModelInfo[]>) {
  let cache: { at: number; models: ModelInfo[] } | undefined;
  return async (force = false): Promise<ModelInfo[]> => {
    if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.models;
    const models = await source(force);
    if (models.length) cache = { at: Date.now(), models };
    return models;
  };
}
