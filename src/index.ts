import { definePlugin } from "@valethq/sdk";
import type { GrokBuildConfig } from "./config";
import { createProvider, PROVIDER_KEY } from "./provider";
import { registerSettings } from "./settings";

export default definePlugin<GrokBuildConfig>({
  activate(ctx) {
    const { provider, reloadModels, dispose } = createProvider(ctx);
    ctx.onDispose(dispose);
    ctx.scopes.provide("inference", provider, { key: PROVIDER_KEY });
    registerSettings(ctx, () => provider.listModels(), reloadModels);
  },
});
