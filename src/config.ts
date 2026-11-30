/** Effort words grok offers today (`reasoning_effort` config option), lowest first. */
export const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export type Effort = string;

export interface GrokBuildConfig {
  /** An xAI API key, resolved by core from its `${secret:...}` ref. Unset keeps grok's own login (`grok login`). */
  apiKey?: string;
  /** Run every grok tool call through valet's tool.call gate (a client pre_tool_use hook). Default true. */
  gateTools?: boolean;
  /** grok tool names valet always refuses, e.g. ["run_terminal_command"]. Needs gateTools. */
  denyTools?: string[];
  /** Close an idle grok session after this long; the next prompt resumes it. 0 never closes. Default 15 min. */
  idleCloseMs?: number;
  /** Model for small side jobs such as session naming. No model turns them off (the default). */
  utilityModel?: { model?: string; effort?: Effort };
  /** ACP child command. Default `grok --no-auto-update agent stdio`. Needs a restart. */
  command?: string[];
}

export const DEFAULT_SECRET = "xai_api_key";
export const DEFAULT_COMMAND = ["grok", "--no-auto-update", "agent", "stdio"];
export const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;

export function spawnCommand(cfg: GrokBuildConfig): string[] {
  return cfg.command?.length ? cfg.command : DEFAULT_COMMAND;
}
