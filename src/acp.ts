import type { AgentInteractionResponse, Logger } from "@valethq/sdk";

export type Obj = Record<string, unknown>;
/** Returns a denial reason to refuse a tool call, or undefined to let it run. */
export type Guard = (call: { name: string; input: unknown; callId: string }) => Promise<string | undefined>;
/** Asks the user through the session turn stream; unresolved when no turn can render the request. */
export type PermissionAsker = (params: Obj) => Promise<AgentInteractionResponse>;
type Pending = { resolve(v: Obj): void; reject(e: Error): void };
/** Called when valet could not answer grok's tool check in time; the session ends its turn. */
export type FailClosed = (reason: string) => void;

/** How long before grok's hook timeout valet stops waiting and denies, so grok never fails open. */
export const hookDeadline = (timeoutMs: number): number =>
  timeoutMs - Math.min(5000, Math.floor(timeoutMs / 4));
type Proc = Bun.Subprocess<"pipe", "pipe", "ignore">;

export interface AcpOptions {
  command: string[];
  /** Extra environment for the child, e.g. XAI_API_KEY. */
  env: Record<string, string>;
  log: Logger;
}

/** The callback id valet registers for grok's `pre_tool_use` client hook. */
export const GATE_HOOK_ID = "valet-gate";

/**
 * `_meta` for session/new and session/resume: grok asks valet (`x.ai/hooks/run`) before every tool call, and
 * waits up to `timeoutMs` (grok takes seconds, at most 600) before it fails open.
 */
export const gateMeta = (timeoutMs: number): Obj => ({
  "x.ai/hooks": { pre_tool_use: [{ hookCallbackIds: [GATE_HOOK_ID], timeout: timeoutMs / 1000 }] },
});

// grok sends its own notifications and requests with a leading underscore (`_x.ai/...`).
const xai = (method: string): string => method.replace(/^_/, "");

const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;

export function errorText(error: Obj): string {
  const message = String(error.message ?? "acp error");
  const data = error.data;
  if (typeof data === "string") return `${message}: ${data}`;
  const inner = (data as Obj | undefined)?.message;
  return typeof inner === "string" ? `${message}: ${inner}` : message;
}

export class AcpClient {
  private proc?: Proc;
  private ready?: Promise<void>;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, (update: Obj) => void>();
  private guards = new Map<string, { guard: Guard; timeoutMs: number }>();
  private failClosed = new Map<string, FailClosed>();
  private askers = new Map<string, PermissionAsker>();
  private delay = MIN_DELAY;
  private retryAt = 0;
  private startedAt = 0;
  private disposed = false;
  generation = 0;
  resumeSupported = false;
  imageSupported = false;
  /** The newest model list grok reported (session/new, session/resume or `x.ai/models/update`). */
  models?: Obj;

  constructor(private opts: AcpOptions) {}

  listen(sessionId: string, fn: (update: Obj) => void): void {
    this.listeners.set(sessionId, fn);
  }

  unlisten(sessionId: string): void {
    this.listeners.delete(sessionId);
  }

  /**
   * Asked before each tool call in the session (the client hook, or a permission request). `timeoutMs` is the
   * hook timeout the session registered with grok; `onFail` ends the turn when valet can't answer in time.
   */
  guard(sessionId: string, fn: Guard, timeoutMs: number, onFail?: FailClosed): void {
    this.guards.set(sessionId, { guard: fn, timeoutMs });
    if (onFail) this.failClosed.set(sessionId, onFail);
  }

  unguard(sessionId: string): void {
    this.guards.delete(sessionId);
    this.failClosed.delete(sessionId);
  }

  asker(sessionId: string, fn: PermissionAsker): void {
    this.askers.set(sessionId, fn);
  }

  unask(sessionId: string): void {
    this.askers.delete(sessionId);
  }

  async request(method: string, params: Obj): Promise<Obj> {
    await this.ensure();
    const r = await this.send(method, params);
    if (r.models && typeof r.models === "object") this.models = r.models as Obj;
    return r;
  }

  /** Best effort: grok keeps the saved session on close, so it can be resumed later. */
  async release(sessionId: string): Promise<void> {
    try {
      await this.send("session/close", { sessionId });
    } catch {}
  }

  notify(method: string, params: Obj): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    this.disposed = true;
    this.proc?.kill();
    this.failAll(new Error("valet-grok-build disposed"));
  }

  ensure(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("valet-grok-build disposed"));
    this.ready ??= this.boot().catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  private async boot(): Promise<void> {
    const wait = this.retryAt - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let proc: Proc;
    try {
      proc = Bun.spawn(this.opts.command, {
        stdin: "pipe",
        stdout: "pipe",
        // grok logs to stderr; nothing there is protocol.
        stderr: "ignore",
        env: { ...process.env, GROK_DISABLE_AUTOUPDATER: "1", ...this.opts.env },
      });
    } catch (e) {
      this.backoff(0);
      throw e;
    }
    this.proc = proc;
    this.startedAt = Date.now();
    this.generation++;
    void this.readLoop(proc);
    void proc.exited.then((code) => this.onExit(proc, code));
    const init = await this.send("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const caps = init.agentCapabilities as Obj | undefined;
    this.resumeSupported = ((caps?.sessionCapabilities ?? {}) as Obj).resume !== undefined;
    this.imageSupported = (caps?.promptCapabilities as Obj | undefined)?.image === true;
    const model = ((init._meta ?? {}) as Obj).modelState;
    if (model && typeof model === "object") this.models = model as Obj;
  }

  private backoff(uptime: number): void {
    if (uptime > MAX_DELAY * 2) this.delay = MIN_DELAY;
    this.retryAt = Date.now() + this.delay;
    this.delay = Math.min(this.delay * 2, MAX_DELAY);
  }

  private onExit(proc: Proc, code: number): void {
    if (this.proc !== proc) return;
    this.proc = undefined;
    this.ready = undefined;
    if (this.disposed) return;
    this.opts.log.warn("grok agent exited", { code });
    this.backoff(Date.now() - this.startedAt);
    this.failAll(new Error(`grok agent exited with code ${code}`));
  }

  private failAll(err: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(err);
  }

  private send(method: string, params: Obj): Promise<Obj> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private write(msg: Obj): void {
    const stdin = this.proc?.stdin;
    if (!stdin) throw new Error("grok agent is not running");
    stdin.write(`${JSON.stringify(msg)}\n`);
    stdin.flush();
  }

  private async readLoop(proc: Proc): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of proc.stdout) {
        buf += decoder.decode(chunk, { stream: true });
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) this.dispatch(line);
        }
      }
    } catch (e) {
      this.opts.log.warn("grok agent read failed", { error: String(e) });
    }
  }

  private dispatch(line: string): void {
    let msg: Obj;
    try {
      msg = JSON.parse(line) as Obj;
    } catch {
      return;
    }
    const { id, method } = msg;
    if (typeof method === "string") {
      const params = (msg.params ?? {}) as Obj;
      if (id === undefined) this.onNotification(method, params);
      else this.onRequest(id as number | string, method, params);
      return;
    }
    const p = this.pending.get(id as number);
    if (!p) return;
    this.pending.delete(id as number);
    const error = msg.error as Obj | undefined;
    if (error) p.reject(new Error(errorText(error)));
    else p.resolve((msg.result ?? {}) as Obj);
  }

  private onNotification(method: string, params: Obj): void {
    // Standard ACP updates and grok's own session notifications (retries, compaction) share one stream.
    if (method === "session/update" || xai(method) === "x.ai/session_notification") {
      this.listeners.get(String(params.sessionId))?.((params.update ?? {}) as Obj);
    } else if (xai(method) === "x.ai/models/update") {
      this.models = params;
    }
  }

  private onRequest(id: number | string, method: string, params: Obj): void {
    const reply = (body: Obj) => this.write({ jsonrpc: "2.0", id, ...body });
    const failed = (error: unknown) => reply({ error: { code: -32603, message: String(error) } });
    if (xai(method) === "x.ai/hooks/run") {
      const sessionId = String(params.sessionId ?? "");
      // A JSON-RPC error makes grok fail open, so the hook always answers with a decision.
      void this.hook(params).then((result) => {
        try {
          reply({ result });
        } catch (e) {
          this.fail(sessionId, `valet could not answer grok's tool check: ${String(e)}`);
        }
      });
    } else if (method === "session/request_permission") {
      this.decide(params).then((outcome) => reply({ result: { outcome } }), failed);
    } else {
      reply({ error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  /** Ends the session's turn because a tool check could not be answered; grok would otherwise run the call. */
  private fail(sessionId: string, reason: string): void {
    this.opts.log.warn("grok tool check failed closed", { sessionId, reason });
    this.failClosed.get(sessionId)?.(reason);
  }

  /**
   * grok's client hook: an empty result lets the call run, `decision: "deny"` refuses it. grok fails open when the
   * hook times out or errors, so valet denies before grok's timeout and ends the turn itself.
   */
  private async hook(params: Obj): Promise<Obj> {
    if (params.hookEventName !== "pre_tool_use") return {};
    const sessionId = String(params.sessionId ?? "");
    const entry = this.guards.get(sessionId);
    // No guard means the session is closing or unknown to valet: refuse rather than run unchecked.
    if (!entry) return { decision: "deny", reason: "valet has no open session for this call" };
    const late = Symbol("late");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof late>((r) => {
      timer = setTimeout(() => r(late), hookDeadline(entry.timeoutMs));
    });
    const verdict = entry
      .guard({
        name: String(params.toolName ?? "tool"),
        input: params.toolInput ?? {},
        callId: String(params.toolUseId ?? ""),
      })
      .catch((e: Error) => `valet's gate failed: ${e.message}`);
    const denial = await Promise.race([verdict, deadline]).finally(() => clearTimeout(timer));
    if (denial === late) {
      const reason = `valet's approval for ${String(params.toolName ?? "a tool")} did not arrive in time`;
      this.fail(sessionId, reason);
      return { decision: "deny", reason };
    }
    if (denial === undefined) return {};
    this.opts.log.info("grok tool call denied by valet", { tool: params.toolName, reason: denial });
    return { decision: "deny", reason: denial };
  }

  // spec-gap: grok 1.0.96 never sent session/request_permission in measurement; kept for builds that do.
  private async decide(params: Obj): Promise<Obj> {
    const sessionId = String(params.sessionId ?? "");
    const toolCall = (params.toolCall ?? {}) as Obj;
    const options = (params.options ?? []) as { optionId: string; kind: string }[];
    const denial = await this.guards.get(sessionId)?.guard({
      name: String(toolCall.title ?? toolCall.kind ?? "tool"),
      input: toolCall.rawInput ?? {},
      callId: String(toolCall.toolCallId ?? ""),
    });
    if (denial !== undefined) {
      const reject =
        options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
      return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    }
    const response = await this.askers.get(sessionId)?.(params);
    if (response?.type === "option" && options.some((o) => o.optionId === response.optionId))
      return { outcome: "selected", optionId: response.optionId };
    return { outcome: "cancelled" };
  }
}
