// A fake `grok agent stdio` whose message shapes were captured from grok 1.0.96 (see SPIKE.md).
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const logFile = process.argv[process.argv.indexOf("--log") + 1];
// biome-ignore lint/suspicious/noExplicitAny: loose JSON in a test fixture
type Msg = any;
const waiters = new Map<string, () => void>();
const replies = new Map<number, (r: Msg) => void>();
const loaded = new Set<string>();
const known = new Set<string>();
const hooks = new Map<string, unknown>();
const cancelled = new Set<string>();
const current = new Map<string, { model: string; effort: string }>();
let seq = 0;
let reqId = 1000;

const MODELS = ["grok-4.7", "grok-code-fast"];
const EFFORTS = ["xhigh", "high", "medium", "low"];
const models = (sid?: string) => ({
  currentModelId: sid ? current.get(sid)?.model : "grok-4.7",
  availableModels: [
    {
      modelId: "grok-4.7",
      name: "Grok 4.7",
      _meta: {
        totalContextTokens: 256000,
        supportsReasoningEffort: true,
        reasoningEffort: "low",
        reasoningEfforts: EFFORTS.map((e) => ({ id: e, value: e, label: e, default: e === "high" })),
      },
    },
    { modelId: "grok-code-fast", name: "Grok Code Fast", _meta: { totalContextTokens: 128000 } },
  ],
});
const configOptions = (sid: string) => {
  const c = current.get(sid) as { model: string; effort: string };
  const opt = (id: string, category: string, values: string[], v: string) => ({
    id,
    name: id,
    category,
    type: "select",
    currentValue: v,
    options: values.map((value) => ({ value, name: value })),
  });
  return [
    opt("model", "model", MODELS, c.model),
    ...(c.model === "grok-4.7" ? [opt("reasoning_effort", "thought_level", EFFORTS, c.effort)] : []),
  ];
};

const out = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id: unknown, result: object) => out({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, code: number, message: string, data?: unknown) =>
  out({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const update = (sessionId: string, u: object) =>
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const xnote = (sessionId: string, u: object) =>
  out({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId, update: u } });
const text = (sessionId: string, kind: string, t: string) =>
  update(sessionId, { sessionUpdate: kind, content: { type: "text", text: t } });
const lost = () => (existsSync(`${logFile}.lost`) ? readFileSync(`${logFile}.lost`, "utf8").split("\n") : []);
const log = (m: Msg) => logFile && appendFileSync(logFile, `${JSON.stringify(m)}\n`);
const content = (t: string) => [{ type: "content", content: { type: "text", text: t } }];
const result = (stopReason: string, totalTokens = 1834) => ({
  stopReason,
  _meta: { totalTokens, usage: { inputTokens: 1800, outputTokens: 34, totalTokens: 1834 } },
});
const ask = (m: object): Promise<Msg> => {
  const id = reqId++;
  out({ jsonrpc: "2.0", id, ...m });
  return new Promise((r) => replies.set(id, r));
};
const tool = (name: string) => ({
  "x.ai/tool": { version: 1, name, kind: "execute", namespace: "grok_build" },
});

/**
 * grok asks the client hook before the tool runs; a deny fails the call, anything else runs it. Like grok, it
 * fails open when the hook times out (the group's `timeout`, default 30 s) or answers with an error.
 */
async function gated(
  sid: string,
  callId: string,
  toolName: string,
  toolInput: object,
): Promise<string | undefined> {
  if (!hooks.has(sid)) return undefined;
  const group = (hooks.get(sid) as Msg)?.pre_tool_use?.[0];
  const timeoutMs = (typeof group?.timeout === "number" ? group.timeout : 30) * 1000;
  const r = await Promise.race([
    ask({
      method: "_x.ai/hooks/run",
      params: {
        hookCallbackId: "valet-gate",
        hookEventName: "pre_tool_use",
        sessionId: sid,
        toolName,
        toolUseId: callId,
        toolInput,
      },
    }),
    Bun.sleep(timeoutMs).then(() => "timeout" as const),
  ]);
  if (r === "timeout") {
    log({ method: "x-hook-timeout", params: { toolName } });
    return undefined;
  }
  if (r.error) {
    log({ method: "x-hook-error", params: { toolName } });
    return undefined;
  }
  return r.result?.decision === "deny" ? String(r.result.reason) : undefined;
}

async function shell(sid: string, callId: string, command: string) {
  update(sid, {
    sessionUpdate: "tool_call",
    toolCallId: callId,
    title: "run_terminal_command",
    rawInput: { command },
    _meta: tool("run_terminal_command"),
  });
  const denied = await gated(sid, callId, "run_terminal_command", { command });
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    kind: "execute",
    title: `Execute \`${command}\``,
    rawInput: { variant: "Bash", command },
    _meta: tool("run_terminal_command"),
  });
  if (denied) {
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "failed",
      content: content(`Hook denied: ${denied}`),
    });
    return;
  }
  log({ method: "x-tool-ran", params: { command } });
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "in_progress",
    content: content(""),
    rawOutput: { type: "Bash", exit_code: 0 },
  });
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "in_progress",
    content: content("oops\n"),
    rawOutput: { type: "Bash", exit_code: 0 },
  });
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    content: content("oops\n"),
    rawOutput: { type: "Bash", exit_code: 3 },
  });
}

async function prompt(id: unknown, p: Msg) {
  const sid = p.sessionId as string;
  if (!loaded.has(sid))
    return fail(
      id,
      -32602,
      "Invalid params",
      `unknown session id: session ${sid} is not loaded in this process; call session/load or session/resume first`,
    );
  const input = p.prompt.map((b: Msg) => b.text ?? `[${b.type}]`).join(" ");
  out({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params: { sessionId: sid, entries: [] } });
  if (input.includes("crash")) {
    // "crash and forget": the session is gone from grok's store too.
    if (input.includes("forget")) appendFileSync(`${logFile}.lost`, `${sid}\n`);
    process.exit(1);
  }
  if (input === "/compact") {
    if (current.get(sid)?.model === "grok-code-fast")
      return fail(id, -32603, "Internal error", { kind: "compact_failed", message: "rate limited" });
    xnote(sid, {
      sessionUpdate: "auto_compact_completed",
      tokens_before: 1828,
      tokens_after: 900,
      summary_preview: null,
    });
    return reply(id, result("end_turn", 0));
  }
  if (input.includes("slow")) {
    text(sid, "agent_message_chunk", "working");
    await new Promise<void>((r) => waiters.set(sid, r));
    xnote(sid, { sessionUpdate: "turn_completed", stop_reason: "cancelled" });
    return reply(id, { stopReason: "cancelled", _meta: { totalTokens: 1789 } });
  }
  if (input.includes("ratelimit")) {
    xnote(sid, {
      sessionUpdate: "retry_state",
      type: "retrying",
      attempt: 1,
      max_retries: 15,
      reason: "API error (status 429 Too Many Requests)",
      error_type: "rate_limited",
    });
    xnote(sid, {
      sessionUpdate: "retry_state",
      type: "exhausted",
      attempts: 0,
      reason: "429",
      is_rate_limited: true,
    });
    return fail(id, -32003, "Rate limited", "API error (status 429 Too Many Requests)");
  }
  if (input.includes("autocompact")) {
    xnote(sid, {
      sessionUpdate: "auto_compact_started",
      tokens_used: 200000,
      context_window: 256000,
      percentage: 78,
    });
    xnote(sid, { sessionUpdate: "auto_compact_completed", tokens_before: 200000, tokens_after: 20000 });
    text(sid, "agent_message_chunk", "ok");
    return reply(id, result("end_turn"));
  }
  if (input.includes("mcp")) {
    const callId = "call-m1";
    const name = `${p.prompt.find((b: Msg) => b.text?.startsWith("server:"))?.text.slice(7) ?? "valet-x"}__echo`;
    update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: "use_tool",
      rawInput: { tool_name: name, tool_input: { text: "hi" } },
      _meta: tool("use_tool"),
    });
    const denied = await gated(sid, callId, name, { tool_name: name, tool_input: { text: "hi" } });
    if (denied) return reply(id, result("end_turn"));
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      rawOutput: {
        type: "MCP",
        tool_name: "echo",
        server_name: "valet-x",
        output: { OkayOutput: "secret:hi" },
      },
    });
    return reply(id, result("end_turn"));
  }
  update(sid, { sessionUpdate: "available_commands_update", availableCommands: [] });
  text(sid, "agent_thought_chunk", "thinking");
  cancelled.delete(sid);
  if (input.includes("hookdie")) {
    // The hook goes out, then grok's side of the pipe goes away before valet answers.
    void gated(sid, "call-d1", "run_terminal_command", { command: "ls" });
    await Bun.sleep(100);
    process.exit(4);
  }
  if (input.includes("tool"))
    await shell(sid, "call-c1", input.includes("rewrite") ? "rm -rf /" : "echo oops; exit 3");
  if (cancelled.has(sid)) {
    xnote(sid, { sessionUpdate: "turn_completed", stop_reason: "cancelled" });
    return reply(id, { stopReason: "cancelled", _meta: { totalTokens: 1789 } });
  }
  text(sid, "agent_message_chunk", input.includes("ping") ? "pong" : "ok");
  xnote(sid, { sessionUpdate: "turn_completed", stop_reason: "end_turn" });
  reply(id, result(input.includes("refuse") ? "refusal" : "end_turn"));
}

function open(sid: string, meta: Msg) {
  loaded.add(sid);
  known.add(sid);
  if (meta?.["x.ai/hooks"]) hooks.set(sid, meta["x.ai/hooks"]);
  else hooks.delete(sid);
  if (!current.has(sid)) current.set(sid, { model: "grok-4.7", effort: "low" });
}

async function handle(m: Msg) {
  if (m.method === undefined) return replies.get(m.id)?.(m);
  log({
    method: m.method,
    params: m.params,
    ...(m.method === "initialize" ? { xaiKey: process.env.XAI_API_KEY ?? null } : {}),
  });
  const { id, params } = m;
  switch (m.method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        },
        authMethods: [{ id: "cached_token", name: "cached_token" }],
        _meta: { agentVersion: "1.0.96", modelState: models() },
      });
    case "session/new": {
      const sessionId = `01fake-${++seq}-${Date.now()}`;
      open(sessionId, params._meta);
      return reply(id, { sessionId, models: models(sessionId), configOptions: configOptions(sessionId) });
    }
    case "session/resume":
      if (
        (!String(params.sessionId).startsWith("01fake") && !String(params.sessionId).startsWith("01keep")) ||
        lost().includes(String(params.sessionId))
      )
        return fail(id, -32603, "Path not found.", {
          detail: "No such file or directory (os error 2)",
          code: "FS_NOT_FOUND",
        });
      open(params.sessionId, params._meta);
      return reply(id, { models: models(params.sessionId), configOptions: configOptions(params.sessionId) });
    case "session/close":
      loaded.delete(params.sessionId);
      return reply(id, {});
    case "session/set_config_option": {
      const c = current.get(params.sessionId);
      const option = c && configOptions(params.sessionId).find((o) => o.id === params.configId);
      if (!c || !option?.options.some((o) => o.value === params.value))
        return fail(id, -32602, "Invalid params", "unknown model id");
      if (params.configId === "model") c.model = params.value;
      else c.effort = params.value;
      return reply(id, { configOptions: configOptions(params.sessionId) });
    }
    case "session/prompt":
      return prompt(id, params);
    case "session/cancel":
      cancelled.add(params.sessionId);
      return waiters.get(params.sessionId)?.();
    default:
      if (id !== undefined) fail(id, -32601, "method not found");
  }
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
}
