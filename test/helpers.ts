import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentProvider, PluginContext, ToolSurface } from "@valethq/sdk";
import type { GrokBuildConfig } from "../src/config";
import plugin from "../src/index";

export const noTools: ToolSurface = {
  list: () => [],
  call: async () => ({ content: [] }),
  authorize: async (_name, input) => ({ input }),
};

export const FAKE = join(import.meta.dir, "fixtures", "fake-grok.ts");
const noop = () => {};

export function fakeCtx(config: GrokBuildConfig, blobs: Record<string, string> = {}) {
  const state: Record<string, unknown> = {};
  const logs: { level: string; msg: string; data?: unknown }[] = [];
  const disposers: (() => void | Promise<void>)[] = [];
  let provided: AgentProvider | undefined;
  const listeners: ((next: GrokBuildConfig, prev: GrokBuildConfig) => void | Promise<void>)[] = [];
  const checks: typeof listeners = [];
  let current = config;
  const logger = (level: string) => (msg: string, data?: Record<string, unknown>) =>
    logs.push({ level, msg, data });
  const ctx = {
    plugin: { version: "0.1.0" },
    http: {
      route: () => ({ dispose() {} }),
      url: (path: string) => `http://127.0.0.1:7437/plugins/valet-grok-build${path}`,
    },
    get config() {
      return current;
    },
    log: { debug: logger("debug"), info: logger("info"), warn: logger("warn"), error: logger("error") },
    onDispose: (fn: () => void) => disposers.push(fn),
    onConfigChange: (fn: (typeof listeners)[number]) => listeners.push(fn),
    onConfigCheck: (fn: (typeof checks)[number]) => checks.push(fn),
    scopes: {
      define: noop,
      provide: (s: string, impl: AgentProvider) => {
        if (s === "inference") provided = impl;
        return { dispose: noop };
      },
    },
    store: {
      sessions: {
        get: () => ({ projectId: "p1" }),
        setProviderState: (id: string, provider: string, s: unknown) => {
          state[`${id}:${provider}`] = s;
        },
      },
      projects: { get: () => ({ workspaceDir: "/tmp" }) },
      blobs: {
        path: (id: string) => {
          const p = blobs[id];
          if (p === undefined) throw new Error(`unknown blob "${id}"`);
          return p;
        },
      },
    },
  } as unknown as PluginContext<GrokBuildConfig>;
  plugin.activate(ctx);
  return {
    provider: provided as AgentProvider,
    state,
    logs,
    ctx,
    setConfig: (patch: Partial<GrokBuildConfig>) => {
      current = { ...current, ...patch };
    },
    /** A settings save as core runs it: checks first (a throw refuses it, nothing changes), then listeners. */
    reconfigure: async (next: GrokBuildConfig) => {
      const prev = current;
      for (const fn of checks) await fn(next, prev);
      for (const fn of listeners) await fn(next, prev);
      current = next;
    },
    dispose: async () => {
      for (const d of disposers.reverse()) await d();
    },
  };
}

export function fakeConfig(extra: GrokBuildConfig = {}): { cfg: GrokBuildConfig; logFile: string } {
  const logFile = join(mkdtempSync(join(tmpdir(), "fake-grok-")), "calls.log");
  return { cfg: { command: ["bun", FAKE, "--log", logFile], ...extra }, logFile };
}

export const calls = (logFile: string): { method: string; params: Record<string, unknown> }[] =>
  readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

export async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of it) {
    if (e.type === "interaction") void e.respond({ type: "option", optionId: "once" });
    events.push(e);
  }
  return events;
}

export const input = (text: string) => ({ content: [{ type: "text" as const, text }] });

export const openOpts = (extra: Partial<Parameters<AgentProvider["open"]>[0]> = {}) => ({
  sessionId: "s1",
  cwd: "/tmp",
  model: "grok-4.7",
  tools: noTools,
  signal: new AbortController().signal,
  ...extra,
});
