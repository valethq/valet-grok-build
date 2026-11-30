import { tmpdir } from "node:os";
import type { PluginContext, UtilityModel } from "@valethq/sdk";
import { type AcpClient, gateMeta } from "./acp";
import { DEFAULT_HOOK_TIMEOUT_MS, type GrokBuildConfig } from "./config";
import { GrokSession } from "./session";
import { utilityModel } from "./settings";

const RULES = "Reply with the answer only. Do not use tools.";

/** Side jobs run in a throwaway grok session in the temp dir with every tool refused, then close it. */
export function createUtility(ctx: PluginContext<GrokBuildConfig>, client: AcpClient): UtilityModel {
  return {
    model: () => utilityModel(ctx)?.model,
    async complete(req, signal) {
      const picked = utilityModel(ctx);
      if (!picked) throw new Error("no utility model is configured");
      const { model, effort } = picked;
      const cwd = tmpdir();
      await client.ensure();
      const meta = gateMeta(DEFAULT_HOOK_TIMEOUT_MS);
      const created = await client.request("session/new", { cwd, mcpServers: [], _meta: meta });
      const id = String(created.sessionId);
      const session = new GrokSession({
        client,
        id,
        cwd,
        model,
        ...(effort === undefined ? {} : { effort }),
        configOptions: created.configOptions,
        mcpServers: [],
        meta,
        idleCloseMs: 0,
        reseeded: false,
        log: ctx.log,
        blobPath: (blobId) => ctx.store.blobs.path(blobId),
        guard: async () => "side jobs run without tools",
        hookTimeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
        onNewId: () => {},
        onClose: () => {},
      });
      try {
        await session.configure();
        let text = "";
        const content = [{ type: "text" as const, text: `${req.system}\n${RULES}\n\n${req.prompt}` }];
        for await (const ev of session.prompt({ content }, signal)) {
          if (ev.type === "text-delta") text += ev.text;
          if (ev.type === "finish" && ev.reason !== "stop")
            throw new Error(ev.error ?? `utility call ended: ${ev.reason}`);
        }
        return text.trim();
      } finally {
        await session.close();
      }
    },
  };
}
