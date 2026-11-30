import { tmpdir } from "node:os";
import {
  type AgentProvider,
  type AgentSession,
  type McpServerEntry,
  type PluginContext,
  type ToolSurface,
  toolEndpoint,
} from "@valethq/sdk";
import { AcpClient, type Guard, gateMeta, type Obj } from "./acp";
import { type GrokBuildConfig, spawnCommand } from "./config";
import { modelLister, toModelInfos } from "./models";
import { GrokSession } from "./session";
import { apiKey, denyTools, gateTools, hookTimeoutMs, idleCloseMs } from "./settings";
import { createUtility } from "./utility";

export const PROVIDER_KEY = "grok-build";

/** ACP's shape for an HTTP MCP server (`mcpCapabilities.http` on initialize). */
export const acpMcpServer = (e: McpServerEntry): Obj => ({
  type: "http",
  name: e.name,
  url: e.url,
  headers: Object.entries(e.headers).map(([name, value]) => ({ name, value })),
});

// One name per session, so one grok process can never route a session's tool calls to another's endpoint.
const serverName = (sessionId: string) => `valet-${sessionId}`;

/** grok's own tool for finding MCP tools; it only reads the tool list. */
const TOOL_SEARCH = "search_tool";

/**
 * The client-hook guard: valet's own MCP tools pass (ToolSurface.call gates them), denied names are refused,
 * and every other grok tool goes through the tool.call gate. grok can't take a rewritten input, so a rewrite
 * is refused rather than run as the model wrote it.
 */
export function toolGuard(tools: ToolSurface, server: string, deny: () => string[]): Guard {
  return async ({ name, input, callId }) => {
    if (name.startsWith(`${server}__`) || name === TOOL_SEARCH) return undefined;
    if (deny().includes(name)) return `${name} is turned off for grok in valet`;
    const verdict = await tools.authorize(name, input, { callId });
    if ("denied" in verdict) return verdict.denied;
    if (JSON.stringify(verdict.input) !== JSON.stringify(input))
      return `valet's policy changed the input for ${name}, and grok can't run a changed input`;
    return undefined;
  };
}

export function createProvider(ctx: PluginContext<GrokBuildConfig>): {
  provider: AgentProvider;
  dispose(): void;
} {
  const cfg = () => ctx.config ?? {};
  const key = apiKey(ctx);
  const client = new AcpClient({
    command: spawnCommand(cfg()),
    env: key ? { XAI_API_KEY: key } : {},
    log: ctx.log,
  });
  const spawned = (c: GrokBuildConfig) => JSON.stringify([c.command, c.apiKey ?? ""]);
  const spawnDrift = "command and apiKey can't change while valet runs";
  // The ACP child is spawned once: refuse a save that changes how it starts, so applied config never
  // drifts from what is running. The config file plus a restart still changes them.
  ctx.onConfigCheck((next, prev) => {
    if (spawned(next) !== spawned(prev))
      throw new Error(`${spawnDrift}: set them in the config file and restart`);
  });
  // spec-gap: file reloads skip onConfigCheck; throwing here keeps applied config on what is running and
  // flags restartRequired. Everything else is read from ctx.config when it is used.
  ctx.onConfigChange((next, prev) => {
    if (spawned(next) !== spawned(prev)) throw new Error(`${spawnDrift}: restart valet to apply them`);
  });
  const sessions = new Set<GrokSession>();
  const tools = toolEndpoint(ctx.http, {
    serverName: "valet",
    version: ctx.plugin.version,
    readBlob: (blobId) => Bun.file(ctx.store.blobs.path(blobId)).bytes(),
  });
  /** grok reports its models on initialize and on every session; a throwaway session is the last resort. */
  const listModels = modelLister(async () => {
    await client.ensure();
    if (!client.models) {
      const r = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      await client.release(String(r.sessionId));
    }
    return toModelInfos(client.models, client.imageSupported);
  });

  const provider: AgentProvider = {
    kind: "agent",
    id: PROVIDER_KEY,
    label: "Grok Build",
    icon: "grok",
    listModels,
    utility: createUtility(ctx, client),
    async open(opts): Promise<AgentSession> {
      const session = ctx.store.sessions.get(opts.sessionId);
      const project = session && ctx.store.projects.get(session.projectId);
      const cwd = project?.workspaceDir ?? opts.cwd;
      await client.ensure();
      const server = serverName(opts.sessionId);
      const mcpServers = [acpMcpServer({ ...tools.expose(opts.sessionId, opts.tools), name: server })];
      const hookTimeout = hookTimeoutMs(ctx);
      const meta = gateTools(ctx) ? gateMeta(hookTimeout) : {};
      let id: string | undefined;
      let configOptions: unknown;
      if (opts.resumeId && client.resumeSupported) {
        try {
          const r = await client.request("session/resume", {
            sessionId: opts.resumeId,
            cwd,
            mcpServers,
            _meta: meta,
          });
          configOptions = r.configOptions;
          id = opts.resumeId;
        } catch (e) {
          ctx.log.warn("grok session/resume failed, reseeding", {
            resumeId: opts.resumeId,
            error: String(e),
          });
        }
      }
      if (!id) {
        const r = await client.request("session/new", { cwd, mcpServers, _meta: meta });
        id = String(r.sessionId);
        configOptions = r.configOptions;
      }
      const gs: GrokSession = new GrokSession({
        client,
        id,
        cwd,
        model: opts.model,
        ...(opts.effort === undefined ? {} : { effort: opts.effort }),
        configOptions,
        mcpServers,
        meta,
        idleCloseMs: idleCloseMs(ctx),
        reseeded: id !== opts.resumeId && opts.resumeId !== undefined,
        log: ctx.log,
        blobPath: (blobId) => ctx.store.blobs.path(blobId),
        // The session registers the guard before configure() can run anything in it.
        guard: toolGuard(opts.tools, server, () => denyTools(ctx)),
        hookTimeoutMs: hookTimeout,
        onNewId: (newId) =>
          ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, { resumeId: newId }),
        onClose: () => {
          sessions.delete(gs);
          tools.revoke(opts.sessionId);
        },
      });
      try {
        await gs.configure();
      } catch (e) {
        await gs.close();
        throw e;
      }
      sessions.add(gs);
      ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, { resumeId: id });
      return gs;
    },
  };
  return { provider, dispose: () => client.dispose() };
}
