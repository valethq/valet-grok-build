import type { AgentEvent, Logger } from "@valethq/sdk";

type Obj = Record<string, unknown>;

interface Call {
  name: string;
  title?: string;
  input?: unknown;
  started: boolean;
  ran: boolean;
  ended: boolean;
}

export interface UpdateState {
  outputs: Map<string, string>;
  calls: Map<string, Call>;
  compacting: boolean;
  /** Any compaction marker seen this turn, so a manual compact that fails silently can still close its pair. */
  compactionSeen: boolean;
  contextTokens?: number;
  log?: Logger;
}

export function newUpdateState(log?: Logger, contextTokens?: number): UpdateState {
  return {
    outputs: new Map(),
    calls: new Map(),
    compacting: false,
    compactionSeen: false,
    log,
    contextTokens,
  };
}

function textOf(content: unknown): string {
  const items = Array.isArray(content) ? (content as Obj[]) : [];
  return items
    .map((c) => {
      const inner = (c.type === "content" ? c.content : c) as Obj | undefined;
      return inner?.type === "text" && typeof inner.text === "string" ? inner.text : "";
    })
    .join("");
}

function chunkText(u: Obj): string {
  const c = u.content as Obj | undefined;
  return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

const hasInput = (v: unknown): boolean =>
  typeof v === "object" && v !== null && Object.keys(v as Obj).length > 0;

/** grok's own tool record: `_meta["x.ai/tool"]` names the tool (`run_terminal_command`, `use_tool`, ...). */
const xaiTool = (u: Obj): Obj | undefined => ((u._meta ?? {}) as Obj)["x.ai/tool"] as Obj | undefined;

// Observed live: an MCP call runs through grok's `use_tool` with `{ tool_name: "<server>__<tool>", tool_input }`.
function mcpCall(rawInput: unknown): { name: string; input: unknown } | undefined {
  const r = (rawInput ?? {}) as Obj;
  if (typeof r.tool_name !== "string") return undefined;
  const name = r.tool_name.includes("__") ? r.tool_name.slice(r.tool_name.indexOf("__") + 2) : r.tool_name;
  return { name, input: r.tool_input ?? {} };
}

// Observed live: a shell call closes with `rawOutput.exit_code`; an MCP call puts its text in
// `rawOutput.output.OkayOutput` (or `ErrorOutput`) and sends no content.
function exitCodeOf(u: Obj): number | undefined {
  const code = ((u.rawOutput ?? {}) as Obj).exit_code;
  return typeof code === "number" ? code : undefined;
}

function rawText(u: Obj): string {
  const out = ((u.rawOutput ?? {}) as Obj).output as Obj | undefined;
  if (!out || typeof out !== "object" || Array.isArray(out)) return "";
  const v = out.OkayOutput ?? out.ErrorOutput;
  return typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
}

function cumulative(callId: string, full: string, state: UpdateState): AgentEvent[] {
  const prev = state.outputs.get(callId) ?? "";
  if (!full) return [];
  const delta = prev && !full.startsWith(prev) ? `\n${full}` : full.slice(prev.length);
  state.outputs.set(callId, prev + delta);
  return delta ? [{ type: "tool-update", callId, outputDelta: delta }] : [];
}

function start(callId: string, call: Call): AgentEvent[] {
  if (call.started) return [];
  call.started = true;
  return [
    {
      type: "tool-start",
      callId,
      name: call.name,
      ...(call.title ? { title: call.title } : {}),
      ...(call.input === undefined ? {} : { input: call.input }),
    },
  ];
}

function mapTool(u: Obj, state: UpdateState): AgentEvent[] {
  const callId = String(u.toolCallId ?? "");
  let call = state.calls.get(callId);
  if (u.sessionUpdate === "tool_call" || !call) {
    call = { name: "tool", started: false, ran: false, ended: false };
    state.calls.set(callId, call);
    state.outputs.set(callId, "");
  }
  const tool = xaiTool(u);
  const mcp = mcpCall(u.rawInput);
  if (mcp) {
    call.name = mcp.name;
    if (hasInput(mcp.input)) call.input = mcp.input;
  } else {
    if (typeof tool?.name === "string") call.name = tool.name;
    if (hasInput(u.rawInput)) call.input = u.rawInput;
  }
  // The announcement's title is the bare tool name; the first update carries the readable one.
  if (typeof u.title === "string" && (u.sessionUpdate === "tool_call_update" || !call.title))
    call.title = u.title;
  const status = u.status;
  const settled = status === "completed" || status === "failed";
  const events: AgentEvent[] = [];
  if (u.sessionUpdate === "tool_call_update" || settled) events.push(...start(callId, call));
  events.push(...cumulative(callId, textOf(u.content) || rawText(u), state));
  if (status === "in_progress" && !call.ran) {
    call.ran = true;
    events.push({ type: "tool-update", callId, status: "running" });
  }
  if (settled && !call.ended) {
    call.ended = true;
    const exitCode = exitCodeOf(u);
    events.push({
      type: "tool-end",
      callId,
      status: status === "completed" ? "done" : "error",
      output: state.outputs.get(callId),
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }
  return events;
}

function compaction(u: Obj, state: UpdateState): AgentEvent[] {
  state.compactionSeen = true;
  if (u.sessionUpdate === "auto_compact_started") {
    if (state.compacting) return [];
    state.compacting = true;
    return [{ type: "compaction-start" }];
  }
  // A manual /compact reports only its end, so the pair opens here.
  const events: AgentEvent[] = state.compacting ? [] : [{ type: "compaction-start" }];
  state.compacting = false;
  if (u.sessionUpdate === "auto_compact_completed")
    events.push({ type: "compaction-end", status: "completed" });
  else if (u.sessionUpdate === "auto_compact_cancelled")
    events.push({ type: "compaction-end", status: "cancelled" });
  else {
    const error = u.error ?? u.reason ?? u.message;
    events.push({
      type: "compaction-end",
      status: "failed",
      ...(typeof error === "string" ? { error } : {}),
    });
  }
  return events;
}

export function mapUpdate(u: Obj, state: UpdateState): AgentEvent[] {
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return chunkText(u) ? [{ type: "text-delta", text: chunkText(u) }] : [];
    case "agent_thought_chunk":
      return chunkText(u) ? [{ type: "reasoning-delta", text: chunkText(u) }] : [];
    case "tool_call":
    case "tool_call_update":
      return mapTool(u, state);
    case "auto_compact_started":
    case "auto_compact_completed":
    case "auto_compact_failed":
    case "auto_compact_cancelled":
      return compaction(u, state);
    case "retry_state": {
      if (u.type !== "retrying") return [];
      const reason = typeof u.reason === "string" ? `: ${u.reason}` : "";
      return [
        {
          type: "notice",
          level: "warning",
          text: `grok is retrying (attempt ${String(u.attempt ?? "?")} of ${String(u.max_retries ?? "?")})${reason}`,
        },
      ];
    }
    default:
      return [];
  }
}

export function mapStop(reason: unknown): {
  reason: "stop" | "cancelled" | "length" | "error";
  error?: string;
} {
  if (reason === "end_turn") return { reason: "stop" };
  if (reason === "cancelled") return { reason: "cancelled" };
  if (reason === "max_tokens" || reason === "max_turn_requests") return { reason: "length" };
  return { reason: "error", error: `stop reason: ${String(reason)}` };
}

/** Closes what a turn left open: an unfinished compaction, so valet never keeps a marker spinning. */
export function drainState(state: UpdateState): AgentEvent[] {
  if (!state.compacting) return [];
  state.compacting = false;
  return [{ type: "compaction-end", status: "failed", error: "the turn ended before compaction finished" }];
}
