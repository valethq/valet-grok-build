import type {
  AgentEvent,
  AgentInteractionRequest,
  AgentInteractionResponse,
  AgentSession,
  Logger,
  ModelContent,
  ModelOptions,
} from "@valethq/sdk";
import type { AcpClient, Guard, Obj } from "./acp";
import { drainState, mapStop, mapUpdate, newUpdateState } from "./events";
import { currentValue, effortValue, optionValues } from "./models";

export interface SessionInit {
  client: AcpClient;
  id: string;
  cwd: string;
  model: string;
  effort?: string;
  configOptions: unknown;
  reseeded: boolean;
  /** ACP MCP servers and `_meta` the session was opened with; a resume passes them again. */
  mcpServers: Obj[];
  meta: Obj;
  /** Close the grok session after this long without a turn; the next prompt resumes it. 0 never closes. */
  idleCloseMs: number;
  log: Logger;
  blobPath(id: string): string;
  /** Guards the session's tool calls; registered again when the session is replaced. */
  guard: Guard;
  /** The hook timeout registered with grok (`gateMeta`); valet answers before it runs out. */
  hookTimeoutMs: number;
  /** The session was replaced by a new grok session; valet stores its id as the resumeId. */
  onNewId(id: string): void;
  onClose(): void;
}

type Block = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export class GrokSession implements AgentSession {
  readonly reseeded: boolean;
  private generation: number;
  /** Closed for idleness: the next turn resumes it. */
  private parked = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private lastUsed?: number;
  /** The session was replaced before the next turn, so that turn sends valet's reseed content. */
  private fresh = false;
  private preamble?: string;
  private effort?: string;
  private active?: {
    push(event: AgentEvent): void;
    asks: Set<(response: AgentInteractionResponse) => void>;
    /** Set when a tool check failed closed; the turn finishes with this error. */
    failure?: string;
  };

  constructor(private init: SessionInit) {
    this.reseeded = init.reseeded;
    this.generation = init.client.generation;
    this.effort = init.effort;
    this.attach();
  }

  /** Registers the guard and the permission asker under the current grok session id. */
  private attach(): void {
    this.init.client.guard(this.init.id, this.init.guard, this.init.hookTimeoutMs, (reason) =>
      this.failClosed(reason),
    );
    this.init.client.asker(this.init.id, (params) => this.askPermission(params));
  }

  /** A tool check valet could not answer: grok got a deny, and the turn is cancelled and ends with the reason. */
  private failClosed(reason: string): void {
    const active = this.active;
    if (active && !active.failure) {
      active.failure = reason;
      active.push({ type: "notice", level: "error", text: reason });
    }
    try {
      this.init.client.notify("session/cancel", { sessionId: this.init.id });
    } catch {}
  }

  get options(): unknown {
    return this.init.configOptions;
  }

  get resumeId(): string {
    return this.init.id;
  }

  async configure(): Promise<void> {
    if (this.init.model) await this.applyModel(this.init.model, { effort: this.effort });
  }

  private async setOption(configId: string, value: string): Promise<void> {
    const r = await this.init.client.request("session/set_config_option", {
      sessionId: this.init.id,
      configId,
      value,
    });
    if (r.configOptions) this.init.configOptions = r.configOptions;
  }

  private async applyModel(id: string, options: ModelOptions): Promise<void> {
    if (currentValue(this.init.configOptions, "model") !== id) {
      try {
        await this.setOption("model", id);
      } catch {
        throw new Error(`model "${id}" is not available in grok`);
      }
    }
    // The effort choices belong to the model just set, so they are read after it.
    const effort = effortValue(options, optionValues(this.init.configOptions, "reasoning_effort"));
    if (effort !== undefined && currentValue(this.init.configOptions, "reasoning_effort") !== effort)
      await this.setOption("reasoning_effort", effort);
  }

  /**
   * Reattaches after a child restart or an idle close; grok's session/resume skips the history replay. A session
   * grok no longer has is replaced by a new one, and the next turn is reseeded.
   */
  private async ready(): Promise<void> {
    const { client, cwd, mcpServers, meta } = this.init;
    clearTimeout(this.idleTimer);
    await client.ensure();
    if (this.generation === client.generation && !this.parked) return;
    let r: Obj;
    try {
      r = await client.request("session/resume", { sessionId: this.init.id, cwd, mcpServers, _meta: meta });
    } catch (e) {
      this.init.log.warn("grok session/resume failed, starting a new session", {
        resumeId: this.init.id,
        error: String(e),
      });
      r = await client.request("session/new", { cwd, mcpServers, _meta: meta });
      client.unguard(this.init.id);
      client.unask(this.init.id);
      this.init.id = String(r.sessionId);
      this.attach();
      this.init.onNewId(this.init.id);
      this.fresh = true;
    }
    this.init.configOptions = r.configOptions ?? this.init.configOptions;
    this.generation = client.generation;
    this.parked = false;
    await this.configure();
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.init.idleCloseMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.active || this.parked || this.generation !== this.init.client.generation) return;
      this.parked = true;
      void this.init.client.release(this.init.id);
    }, this.init.idleCloseMs);
    this.idleTimer.unref?.();
  }

  async setModel(model: string, options: ModelOptions): Promise<void> {
    await this.ready();
    this.effort = options.effort;
    await this.applyModel(model, options);
    this.init.model = model;
    this.scheduleIdle();
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.init.client.unlisten(this.init.id);
    this.init.client.unguard(this.init.id);
    this.init.client.unask(this.init.id);
    this.init.onClose();
    if (this.generation === this.init.client.generation && !this.parked)
      await this.init.client.release(this.init.id);
  }

  private askPermission(params: Record<string, unknown>): Promise<AgentInteractionResponse> {
    const active = this.active;
    const denied: AgentInteractionResponse = { type: "option", optionId: "deny" };
    if (!active) return Promise.resolve(denied);
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const title = String(toolCall.title ?? toolCall.kind ?? "Tool call");
    const rawOptions = Array.isArray(params.options) ? (params.options as Record<string, unknown>[]) : [];
    const options: NonNullable<AgentInteractionRequest["options"]> = rawOptions.map((option) => {
      const kind = String(option.kind ?? "");
      return {
        id: String(option.optionId ?? ""),
        label: String(option.name ?? option.optionId ?? "Choose"),
        tone: kind.startsWith("allow")
          ? ("allow" as const)
          : kind.startsWith("reject")
            ? ("deny" as const)
            : ("neutral" as const),
        ...(kind.endsWith("_once")
          ? { persistence: "once" as const }
          : kind.endsWith("_always")
            ? { persistence: "always" as const }
            : {}),
      };
    });
    return new Promise<AgentInteractionResponse>((resolve) => {
      const respond = (response: AgentInteractionResponse) => {
        if (!active.asks.delete(respond)) return;
        resolve(response);
      };
      active.asks.add(respond);
      active.push({
        type: "interaction",
        request: {
          kind: "permission",
          title,
          summary: title,
          callId: String(toolCall.toolCallId ?? ""),
          detail: toolCall,
          ...(options.length ? { options } : {}),
        },
        respond,
      });
    });
  }

  private async promptBlocks(input: { content: ModelContent[]; preamble?: string }): Promise<Block[]> {
    const head = input.preamble?.split(/\n(?=## )/) ?? [];
    const content = await Promise.all(input.content.map((c) => this.contentBlock(c)));
    return [
      ...head.filter((t) => !!t).map((text): Block => ({ type: "text", text })),
      ...content.filter((b): b is Block => b !== undefined),
    ];
  }

  private async contentBlock(c: ModelContent): Promise<Block | undefined> {
    if (c.type === "text") return { type: "text", text: c.text };
    if (c.type !== "image") return undefined;
    if (!this.init.client.imageSupported)
      return { type: "text", text: "[image not sent: grok does not accept images]" };
    const bytes = await Bun.file(this.init.blobPath(c.blobId)).bytes();
    return { type: "image", mimeType: c.mime, data: Buffer.from(bytes).toString("base64") };
  }

  async *prompt(
    input: Parameters<AgentSession["prompt"]>[0],
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    let blocks: Block[];
    try {
      if (input.preamble) this.preamble = input.preamble;
      await this.ready();
      const fresh = this.fresh;
      const content = fresh && input.reseed ? await input.reseed() : input.content;
      const preamble = input.preamble ?? (fresh ? this.preamble : undefined);
      this.fresh = false;
      blocks = await this.promptBlocks({ content, ...(preamble ? { preamble } : {}) });
    } catch (e) {
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    yield* this.turn(blocks, signal, false);
  }

  /** `/compact` is a grok slash command, so it goes through session/prompt. grok's takes no instructions. */
  async *compact(instructions: string | undefined, signal: AbortSignal): AsyncIterable<AgentEvent> {
    try {
      await this.ready();
    } catch (e) {
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    if (instructions) this.init.log.debug("grok /compact takes no instructions; dropping them");
    yield* this.turn([{ type: "text", text: "/compact" }], signal, true);
  }

  private async *turn(blocks: Block[], signal: AbortSignal, compacting: boolean): AsyncIterable<AgentEvent> {
    const { client, id } = this.init;
    const state = newUpdateState(this.init.log, this.lastUsed);
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    const push = (e: AgentEvent) => {
      queue.push(e);
      wake?.();
    };
    const asks = new Set<(response: AgentInteractionResponse) => void>();
    const active: NonNullable<GrokSession["active"]> = { push, asks };
    this.active = active;
    client.listen(id, (u) => {
      for (const e of mapUpdate(u, state)) push(e);
    });
    const cancel = () => client.notify("session/cancel", { sessionId: id });
    signal.addEventListener("abort", cancel);
    // A /compact that fails before any marker (a rate limit, say) still opens and closes its pair.
    const closeCompaction = (error: string) => {
      if (!compacting || state.compactionSeen) return;
      push({ type: "compaction-start" });
      push({ type: "compaction-end", status: "failed", error });
    };
    client
      .request("session/prompt", { sessionId: id, prompt: blocks })
      .then(
        (r) => {
          const meta = (r._meta ?? {}) as Record<string, unknown>;
          const usage = (meta.usage ?? {}) as Record<string, number>;
          // `_meta.totalTokens` is the last model call's input + output: how full the context is now.
          if (typeof meta.totalTokens === "number" && meta.totalTokens > 0)
            state.contextTokens = meta.totalTokens;
          push({
            type: "usage",
            contextTokens: state.contextTokens,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          });
          for (const e of drainState(state)) push(e);
          const stop = mapStop(r.stopReason);
          if (stop.reason === "error") closeCompaction(stop.error ?? "compaction failed");
          if (active.failure) push({ type: "finish", reason: "error", error: active.failure });
          else push({ type: "finish", ...stop });
        },
        (e: Error) => {
          for (const ev of drainState(state)) push(ev);
          closeCompaction(e.message);
          push({ type: "finish", reason: "error", error: active.failure ?? e.message });
        },
      )
      .finally(() => {
        done = true;
        wake?.();
      });
    if (signal.aborted) cancel();
    try {
      while (true) {
        const next = queue.shift();
        if (next) yield next;
        else if (done) return;
        else await new Promise<void>((r) => (wake = r));
      }
    } finally {
      this.lastUsed = state.contextTokens;
      signal.removeEventListener("abort", cancel);
      client.unlisten(id);
      if (this.active === active) this.active = undefined;
      for (const respond of asks) respond({ type: "option", optionId: "deny" });
      asks.clear();
      this.scheduleIdle();
    }
  }
}
