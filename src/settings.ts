import type { ModelInfo, Option, PluginContext } from "@valethq/sdk";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_IDLE_CLOSE_MS,
  type Effort,
  type GrokBuildConfig,
  HOOK_TIMEOUT_RANGE,
} from "./config";

type Ctx = PluginContext<GrokBuildConfig>;

/** The key from the apiKey setting. Undefined leaves grok on its own login or an inherited XAI_API_KEY. */
export const apiKey = (ctx: Ctx): string | undefined => ctx.config?.apiKey?.trim() || undefined;

/** On by default: every grok tool call is checked by valet's tool.call gate before it runs. */
export const gateTools = (ctx: Ctx): boolean => ctx.config?.gateTools ?? true;

/** grok's wait for a tool check, clamped to what grok accepts. */
export function hookTimeoutMs(ctx: Ctx): number {
  const v = ctx.config?.hookTimeoutMs;
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(HOOK_TIMEOUT_RANGE.max, Math.max(HOOK_TIMEOUT_RANGE.min, v));
}

export const denyTools = (ctx: Ctx): string[] => ctx.config?.denyTools ?? [];

export function idleCloseMs(ctx: Ctx): number {
  const v = ctx.config?.idleCloseMs;
  return typeof v === "number" && v >= 0 ? v : DEFAULT_IDLE_CLOSE_MS;
}

/** The Utility model and its effort; no model (or an empty one) turns it off. */
export function utilityModel(ctx: Ctx): { model: string; effort?: Effort } | undefined {
  const v = ctx.config?.utilityModel;
  const model = v?.model?.trim() ?? "";
  if (model === "") return undefined;
  const effort = v?.effort?.trim();
  return effort ? { model, effort } : { model };
}

/** settings@2: model and effort pickers for the Utility model setting. */
export function registerSettings(ctx: Ctx, listModels: () => Promise<ModelInfo[]>): void {
  ctx.scopes.define({ name: "settings", version: 2, cardinality: "many" });
  ctx.scopes.provide("settings", {
    options: {
      models: async (): Promise<Option[]> =>
        (await listModels()).map((m) => ({ value: m.id, label: m.name })),
      efforts: async ({ model }): Promise<Option[]> =>
        ((await listModels()).find((m) => m.id === model)?.efforts ?? []).map((e) => ({ value: e })),
    },
  });
}
