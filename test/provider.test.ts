import { afterEach, expect, test } from "bun:test";
import type { AgentEvent, AgentSession, ToolSurface } from "@valethq/sdk";
import { calls, collect, fakeConfig, fakeCtx, input, noTools, openOpts } from "./helpers";

type Harness = ReturnType<typeof fakeCtx>;
const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.dispose();
});

function harness(extra = {}) {
  const { cfg, logFile } = fakeConfig(extra);
  const h = fakeCtx(cfg);
  open.push(h);
  return { ...h, logFile };
}

function compactOf(s: AgentSession, instructions: string | undefined): AsyncIterable<AgentEvent> {
  if (!s.compact) throw new Error("no compact");
  return s.compact(instructions, new AbortController().signal);
}

const byType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

function recordingTools(verdict: (name: string, input: unknown) => { input: unknown } | { denied: string }) {
  const seen: { name: string; input: unknown; callId: string }[] = [];
  const tools: ToolSurface = {
    ...noTools,
    authorize: async (name, input, call) => {
      seen.push({ name, input, callId: call.callId });
      return verdict(name, input);
    },
  };
  return { tools, seen };
}

test("lists grok's models with efforts lowest first and the configured default", async () => {
  const h = harness();
  const models = await h.provider.listModels();
  expect(models.map((m) => m.id)).toEqual(["grok-4.7", "grok-code-fast"]);
  expect(models[0]).toMatchObject({
    name: "Grok 4.7",
    contextWindow: 256000,
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "low",
    input: ["text", "image"],
  });
  expect(models[1]).toMatchObject({ reasoning: false, contextWindow: 128000 });
  expect(models[1]?.efforts).toBeUndefined();
});

test("opens a session with valet's MCP server and the gate hook, and stores the grok id", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts({ effort: "high" }));
  const created = calls(h.logFile).find((c) => c.method === "session/new");
  const server = ((created?.params.mcpServers ?? []) as Record<string, unknown>[])[0];
  expect(server).toMatchObject({ type: "http", name: "valet-s1" });
  expect(created?.params._meta).toEqual({
    "x.ai/hooks": { pre_tool_use: [{ hookCallbackIds: ["valet-gate"], timeout: 120 }] },
  });
  expect(h.state["s1:grok-build"]).toEqual({ resumeId: s.resumeId });
  const set = calls(h.logFile).filter((c) => c.method === "session/set_config_option");
  expect(set.map((c) => [c.params.configId, c.params.value])).toEqual([["reasoning_effort", "high"]]);
  await s.close();
  expect(calls(h.logFile).some((c) => c.method === "session/close")).toBe(true);
});

test("an unset effort leaves grok on its own default", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  expect(calls(h.logFile).filter((c) => c.method === "session/set_config_option")).toEqual([]);
  await s.close();
});

test("streams text, reasoning, usage and a stop", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const events = await collect(s.prompt(input("ping"), new AbortController().signal));
  expect(byType(events, "text-delta").map((e) => e.text)).toEqual(["pong"]);
  expect(byType(events, "reasoning-delta").map((e) => e.text)).toEqual(["thinking"]);
  expect(byType(events, "usage")[0]).toEqual({
    type: "usage",
    contextTokens: 1834,
    inputTokens: 1800,
    outputTokens: 34,
  });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  await s.close();
});

test("puts the preamble before the message as separate text blocks", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  await collect(
    s.prompt(
      { ...input("ping"), preamble: "## Persona\nbe kind\n## Rules\nbe brief" },
      new AbortController().signal,
    ),
  );
  const sent = calls(h.logFile).find((c) => c.method === "session/prompt");
  expect(((sent?.params.prompt ?? []) as { text: string }[]).map((b) => b.text)).toEqual([
    "## Persona\nbe kind",
    "## Rules\nbe brief",
    "ping",
  ]);
  await s.close();
});

test("maps a grok shell call through the gate into tool events", async () => {
  const h = harness();
  const { tools, seen } = recordingTools((_n, i) => ({ input: i }));
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("tool"), new AbortController().signal));
  expect(seen).toEqual([
    { name: "run_terminal_command", input: { command: "echo oops; exit 3" }, callId: "call-c1" },
  ]);
  expect(byType(events, "tool-start")[0]).toMatchObject({
    callId: "call-c1",
    name: "run_terminal_command",
    title: "Execute `echo oops; exit 3`",
  });
  expect(byType(events, "tool-update").map((e) => e.outputDelta ?? e.status)).toEqual(["running", "oops\n"]);
  expect(byType(events, "tool-end")).toEqual([
    { type: "tool-end", callId: "call-c1", status: "done", output: "oops\n", exitCode: 3 },
  ]);
  await s.close();
});

test("a gate denial stops the call before grok runs it", async () => {
  const h = harness();
  const { tools } = recordingTools(() => ({ denied: "no shell today" }));
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("tool"), new AbortController().signal));
  const end = byType(events, "tool-end")[0];
  expect(end).toMatchObject({ status: "error", output: "Hook denied: no shell today" });
  expect(byType(events, "tool-update").some((e) => e.status === "running")).toBe(false);
  await s.close();
});

test("an approval that outlasts grok's hook timeout is denied before grok fails open, and the turn ends", async () => {
  const h = harness({ hookTimeoutMs: 5000 });
  const tools: ToolSurface = { ...noTools, authorize: () => new Promise(() => {}) };
  const s = await h.provider.open(openOpts({ tools }));
  const created = calls(h.logFile).find((c) => c.method === "session/new");
  expect(created?.params._meta).toEqual({
    "x.ai/hooks": { pre_tool_use: [{ hookCallbackIds: ["valet-gate"], timeout: 5 }] },
  });
  const events = await collect(s.prompt(input("tool"), new AbortController().signal));
  const methods = calls(h.logFile).map((c) => c.method);
  expect(methods).not.toContain("x-hook-timeout");
  expect(methods).not.toContain("x-tool-ran");
  expect(methods).toContain("session/cancel");
  const reason = "valet's approval for run_terminal_command did not arrive in time";
  expect(byType(events, "notice").map((e) => e.text)).toContain(reason);
  expect(byType(events, "tool-end")[0]).toMatchObject({ status: "error", output: `Hook denied: ${reason}` });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: reason });
  await s.close();
}, 15_000);

test("a gate that throws answers deny, never an error grok would fail open on", async () => {
  const h = harness();
  const tools: ToolSurface = {
    ...noTools,
    authorize: async () => {
      throw new Error("policy store offline");
    },
  };
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("tool"), new AbortController().signal));
  const methods = calls(h.logFile).map((c) => c.method);
  expect(methods).not.toContain("x-hook-error");
  expect(methods).not.toContain("x-tool-ran");
  expect(byType(events, "tool-end")[0]?.output).toBe(
    "Hook denied: valet's gate failed: policy store offline",
  );
  await s.close();
});

test("a tool check valet can't deliver to grok fails closed", async () => {
  const h = harness();
  const tools: ToolSurface = {
    ...noTools,
    authorize: async (_n, i) => {
      await Bun.sleep(300);
      return { input: i };
    },
  };
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("hookdie"), new AbortController().signal));
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  await Bun.sleep(400);
  expect(calls(h.logFile).map((c) => c.method)).not.toContain("x-tool-ran");
  expect(h.logs.some((l) => l.msg === "grok tool check failed closed")).toBe(true);
  await s.close();
}, 15_000);

test("a rewritten input is refused, because grok can't run it", async () => {
  const h = harness();
  const { tools } = recordingTools(() => ({ input: { command: "echo safe" } }));
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("tool rewrite"), new AbortController().signal));
  expect(byType(events, "tool-end")[0]?.output).toContain("can't run a changed input");
  await s.close();
});

test("denyTools refuses a tool without asking the gate", async () => {
  const h = harness({ denyTools: ["run_terminal_command"] });
  const { tools, seen } = recordingTools((_n, i) => ({ input: i }));
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(s.prompt(input("tool"), new AbortController().signal));
  expect(seen).toEqual([]);
  expect(byType(events, "tool-end")[0]?.output).toContain("turned off for grok");
  await s.close();
});

test("valet's own MCP tools skip the hook gate and show their MCP output", async () => {
  const h = harness();
  const { tools, seen } = recordingTools((_n, i) => ({ input: i }));
  const s = await h.provider.open(openOpts({ tools }));
  const events = await collect(
    s.prompt(
      {
        content: [
          { type: "text", text: "mcp" },
          { type: "text", text: "server:valet-s1" },
        ],
      },
      new AbortController().signal,
    ),
  );
  expect(seen).toEqual([]);
  expect(byType(events, "tool-start")[0]).toMatchObject({ name: "echo", input: { text: "hi" } });
  expect(byType(events, "tool-end")[0]).toMatchObject({ status: "done", output: "secret:hi" });
  await s.close();
});

test("another session's MCP tool goes through the gate", async () => {
  const h = harness();
  const { tools, seen } = recordingTools(() => ({ denied: "not yours" }));
  const s = await h.provider.open(openOpts({ tools }));
  await collect(
    s.prompt(
      {
        content: [
          { type: "text", text: "mcp" },
          { type: "text", text: "server:valet-s2" },
        ],
      },
      new AbortController().signal,
    ),
  );
  expect(seen.map((c) => c.name)).toEqual(["valet-s2__echo"]);
  await s.close();
});

test("gateTools false opens sessions without the hook", async () => {
  const h = harness({ gateTools: false });
  const s = await h.provider.open(openOpts());
  expect(calls(h.logFile).find((c) => c.method === "session/new")?.params._meta).toEqual({});
  await s.close();
});

test("reopens a stored session with session/resume and the hook", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts({ resumeId: "01keep-1" }));
  expect(s.resumeId).toBe("01keep-1");
  expect((s as unknown as { reseeded: boolean }).reseeded).toBe(false);
  const resumed = calls(h.logFile).find((c) => c.method === "session/resume");
  expect(resumed?.params._meta).toBeDefined();
  expect(calls(h.logFile).some((c) => c.method === "session/new")).toBe(false);
  await s.close();
});

test("a session grok no longer has is reseeded under a new id", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts({ resumeId: "gone" }));
  expect(s.resumeId).not.toBe("gone");
  expect((s as unknown as { reseeded: boolean }).reseeded).toBe(true);
  expect(h.state["s1:grok-build"]).toEqual({ resumeId: s.resumeId });
  expect(h.logs.some((l) => l.msg.includes("reseeding"))).toBe(true);
  await s.close();
});

test("abort sends session/cancel and finishes cancelled", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const ac = new AbortController();
  const events: AgentEvent[] = [];
  for await (const e of s.prompt(input("slow"), ac.signal)) {
    events.push(e);
    if (e.type === "text-delta") ac.abort();
  }
  expect(calls(h.logFile).some((c) => c.method === "session/cancel")).toBe(true);
  expect(events.at(-1)).toEqual({ type: "finish", reason: "cancelled" });
  await s.close();
});

test("a crashed grok finishes the turn with an error and the next turn resumes on a new child", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const crashed = await collect(s.prompt(input("crash"), new AbortController().signal));
  expect(crashed.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const events = await collect(s.prompt(input("ping"), new AbortController().signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  const methods = calls(h.logFile).map((c) => c.method);
  expect(methods.filter((m) => m === "initialize").length).toBe(2);
  expect(methods.at(-2)).toBe("session/resume");
  await s.close();
}, 15_000);

test("a session lost with its child is replaced, stored, and the next turn sends valet's reseed", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const before = s.resumeId;
  await collect(s.prompt({ ...input("ping"), preamble: "persona" }, new AbortController().signal));
  await collect(s.prompt(input("crash and forget"), new AbortController().signal));
  const reseed = async () => input("ping, with history").content;
  const events = await collect(s.prompt({ ...input("hello"), reseed }, new AbortController().signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(s.resumeId).not.toBe(before);
  expect(h.state["s1:grok-build"]).toEqual({ resumeId: s.resumeId });
  const prompts = calls(h.logFile).filter((c) => c.method === "session/prompt");
  expect(((prompts.at(-1)?.params.prompt ?? []) as { text: string }[]).map((b) => b.text)).toEqual([
    "persona",
    "ping, with history",
  ]);
  await s.close();
}, 15_000);

test("compact sends /compact and closes the compaction pair", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const events = await collect(compactOf(s, "keep the plan"));
  expect(events.map((e) => e.type)).toEqual(["compaction-start", "compaction-end", "usage", "finish"]);
  expect(byType(events, "compaction-end")[0]?.status).toBe("completed");
  const sent = calls(h.logFile).find((c) => c.method === "session/prompt");
  expect(((sent?.params.prompt ?? []) as { text: string }[])[0]?.text).toBe("/compact");
  await s.close();
});

test("a compact that fails before any marker still opens and closes its pair", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts({ model: "grok-code-fast" }));
  const events = await collect(compactOf(s, undefined));
  expect(events.map((e) => e.type)).toEqual(["compaction-start", "compaction-end", "finish"]);
  expect(byType(events, "compaction-end")[0]).toMatchObject({
    status: "failed",
    error: "Internal error: rate limited",
  });
  await s.close();
});

test("an automatic compaction mid-turn is mirrored", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const events = await collect(s.prompt(input("autocompact"), new AbortController().signal));
  expect(events.map((e) => e.type).slice(0, 2)).toEqual(["compaction-start", "compaction-end"]);
  await s.close();
});

test("rate-limit retries become a warning and the error carries grok's reason", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const events = await collect(s.prompt(input("ratelimit"), new AbortController().signal));
  expect(byType(events, "notice")).toEqual([
    {
      type: "notice",
      level: "warning",
      text: "grok is retrying (attempt 1 of 15): API error (status 429 Too Many Requests)",
    },
  ]);
  expect(events.at(-1)).toEqual({
    type: "finish",
    reason: "error",
    error: "Rate limited: API error (status 429 Too Many Requests)",
  });
  await s.close();
});

test("a refusal finishes as an error", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  const events = await collect(s.prompt(input("refuse"), new AbortController().signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: "stop reason: refusal" });
  await s.close();
});

test("an idle session is closed and resumed by the next prompt", async () => {
  const h = harness({ idleCloseMs: 50 });
  const s = await h.provider.open(openOpts());
  await collect(s.prompt(input("ping"), new AbortController().signal));
  await Bun.sleep(150);
  expect(calls(h.logFile).some((c) => c.method === "session/close")).toBe(true);
  const events = await collect(s.prompt(input("ping"), new AbortController().signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  const methods = calls(h.logFile).map((c) => c.method);
  expect(methods.slice(-2)).toEqual(["session/resume", "session/prompt"]);
  await s.close();
});

test("setModel switches the model, then the effort the new model offers", async () => {
  const h = harness();
  const s = await h.provider.open(openOpts());
  await s.setModel?.("grok-code-fast", {});
  await s.setModel?.("grok-4.7", { effort: "xhigh" });
  const set = calls(h.logFile).filter((c) => c.method === "session/set_config_option");
  expect(set.map((c) => [c.params.configId, c.params.value])).toEqual([
    ["model", "grok-code-fast"],
    ["model", "grok-4.7"],
    ["reasoning_effort", "xhigh"],
  ]);
  await expect(s.setModel?.("grok-9", {})).rejects.toThrow('model "grok-9" is not available in grok');
  await s.close();
});

test("the API key reaches grok as XAI_API_KEY", async () => {
  const h = harness({ apiKey: "xai-test" });
  await h.provider.listModels();
  expect((calls(h.logFile)[0] as unknown as { xaiKey: string }).xaiKey).toBe("xai-test");
});

test("a save that changes the command or key is refused while valet runs", async () => {
  const h = harness();
  await expect(h.reconfigure({ ...h.ctx.config, command: ["grok", "agent", "stdio"] })).rejects.toThrow(
    "can't change while valet runs",
  );
  await h.reconfigure({ ...h.ctx.config, idleCloseMs: 1000 });
});

test("the utility model answers in a throwaway session with tools refused", async () => {
  const h = harness({ utilityModel: { model: "grok-4.7", effort: "low" } });
  expect(h.provider.utility?.model()).toBe("grok-4.7");
  const text = await h.provider.utility?.complete(
    { system: "Name it.", prompt: "tool" },
    new AbortController().signal,
  );
  expect(text).toBe("ok");
  const methods = calls(h.logFile).map((c) => c.method);
  expect(methods).toContain("session/close");
});

test("no utility model turns side jobs off", async () => {
  const h = harness();
  expect(h.provider.utility?.model()).toBeUndefined();
  await expect(
    h.provider.utility?.complete({ system: "", prompt: "" }, new AbortController().signal),
  ).rejects.toThrow("no utility model");
});
