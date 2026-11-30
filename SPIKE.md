# Spike: `grok agent stdio` (Grok Build TUI 1.0.96)

Measured on a Linux x86_64 host on 2026-11-30 with `grok 1.0.96 (d7d7ffad0170) [stable]`, signed in with a grok.com account (`~/.grok/auth.json`, free tier), from a raw JSON-RPC capture client. Nothing here used `XAI_API_KEY`.

## ACP or `grok -p`

ACP. Measured side by side:

- **Speed.** `grok -p "…" --output-format streaming-json` took 2.6 s wall for a one-word reply, because every turn starts a new process. Over ACP, one long-lived child answered the same prompt about 1.3 s after `session/prompt`; `session/new` itself takes about 0.2 s.
- **Tool gate.** ACP has a client hook (below) that runs before every tool call. `-p` has no way to ask valet, only `--always-approve`, `--allow` and `--deny`.
- **Control.** ACP has `session/cancel`, `session/set_config_option` for model and effort, `session/resume`, `session/close`, and per-session MCP servers. `-p` would need a process per turn and `--resume <id>`.

## What was measured

- **Initialize.** `agentCapabilities`: `loadSession`, image prompts, `mcpCapabilities.http/sse`, `sessionCapabilities: { list, resume, close }` (no delete). `_meta.modelState` already carries the model list. `authMethods` are `cached_token` and `grok.com`; with a cached login nothing else is needed.
- **Models.** This account offers one model, `grok-4.7` (256k context, efforts `xhigh/high/medium/low`; catalog default `high`, the user's `~/.grok/config.toml` default `low`). `session/new` returns `models.availableModels` and `configOptions` with ids `model` and `reasoning_effort`. `set_config_option` with an unknown model fails with `-32602 Invalid params: unknown model id`. The "third-party models" from the rebrand post are not offered to this account on this build.
- **Updates.** Standard `session/update` carries `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `session_info_update` (title), `available_commands_update`, `config_option_update`, `user_message_chunk` (replay only). grok's own updates come on `_x.ai/session_notification`: `retry_state`, `turn_completed` (with usage), `response_completed`, `pending_interaction`, `interaction_resolved`, `hook_annotation`, `model_changed`, `auto_compact_*`, `tool_call_delta_chunk`. Plus many `_x.ai/*` notifications that valet does not need (queue, settings, announcements, setup phases, MCP status).
- **Tool calls.** `tool_call` names the tool in `_meta["x.ai/tool"].name` (`run_terminal_command`, `read_file`, `search_replace`, …) and its title is the bare name; the first `tool_call_update` carries the readable title (`Execute \`ls -la .\``). Shell output arrives as cumulative `content`text; the close carries`rawOutput.exit_code`. MCP tools are deferred: the model first calls `search_tool`, then `use_tool`with`{ tool_name: "<server>__<tool>", tool_input }`, and the result is in `rawOutput.output.OkayOutput`with no`content`.
- **Prompt result.** `{ stopReason, _meta: { totalTokens, inputTokens, outputTokens, usage: { inputTokens, outputTokens, …, modelCalls, costUsdTicks } } }`. `_meta.totalTokens` is the last model call's size (used as context fill); `_meta.usage` is the turn's total.
- **Resume.** `session/resume` in a new process reattaches without replaying history and the model remembers the earlier turns. `session/load` replays history as `user_message_chunk` / `agent_message_chunk` plus `_x.ai/session/update` with `isReplay`. Resuming an unknown id fails with `-32603 Path not found.` (`FS_NOT_FOUND`). Prompting a session that is not loaded in this process fails with `-32602 … call session/load or session/resume first`.
- **Cancel.** `session/cancel` 2.5 s into a long reply ended the turn about 20 ms later: `stopReason: "cancelled"`, `cancellationCategory: "MidTurnAbort"`.
- **Compaction.** Sending `/compact` as a prompt works. A successful manual compact reports only `auto_compact_completed` (`tokens_before`, `tokens_after`), then `end_turn` with `totalTokens: 0`. A failed one answers the prompt with `-32603 Internal error`, `data: { kind: "compact_failed", message }`, and no marker. The binary also names `auto_compact_started`, `auto_compact_failed` and `auto_compact_cancelled`; those were not seen live. grok's `/compact` takes no instructions.
- **Rate limits.** The free tier allowed about 21 requests a minute. A turn over the limit retries with `retry_state: retrying` notifications (up to 15), then the prompt fails with `-32003 Rate limited` and a 429 message. Running six spike sessions back to back hit it.
- **Auto-update.** `--no-auto-update` (before `agent`) and `GROK_DISABLE_AUTOUPDATER=1` are both accepted. grok announces a newer "unified" channel (`grok update --channel unified`) that this build does not run.

## Permissions: what grok asks the client

- **grok never sent `session/request_permission`.** In a session with no `yoloMode`, `ls`, `touch` in the workspace, and `curl … && touch /tmp/…` outside it all ran without asking the client. Each showed `pending_interaction` then `interaction_resolved` within a millisecond. The docs say agent sessions start in ask mode, but nothing reached the client. Without a gate, every grok tool call runs unchecked.
- **Why (found later):** this is grok's documented policy, not a bug. grok merges the allow rules in `~/.claude/settings.json` and `settings.local.json` into its own (bundled `22-permissions-and-safety.md`, "Claude Code Compatibility"). On this host they allow `Bash` and `Read(*)`, so ask mode had nothing left to ask about. The debug log shows `merged permission rules from multiple files files=2 total_rules=3`, and the hook still saw `permissionMode: "default"`. `session/request_permission` only goes out when the policy result is ask. A host's local rules can therefore turn the ask off without the client knowing, which is why the plugin gates through the hook and does not rely on it.
- **The client hook works as a real pre-check.** Registering `_meta: { "x.ai/hooks": { "pre_tool_use": [{ "hookCallbackIds": ["valet-gate"] }] } }` on `session/new` (and again on `session/resume`) makes grok send a request `_x.ai/hooks/run` with `{ hookCallbackId, hookEventName: "pre_tool_use", sessionId, toolName, toolUseId, toolInput, cwd, permissionMode }` before the tool runs. Replying `{ decision: "deny", reason }` blocked `touch /tmp/grokspike-hook`: the file was not created and the call closed `failed` with `Hook denied: <reason>`. Replying `{}` let it run. Both measured on new and on resumed sessions. MCP calls arrive with `toolName: "<server>__<tool>"`.
- This hook is **not in grok's bundled docs**; the shape comes from the capture plus strings in the binary. The binary says a hook that times out or hits a transport error **fails open**, and that client hooks "cannot ask yet". grok's source (`xai-grok-shell`, `extensions/hooks.rs`) sets the default to 30 s, takes a per-group `timeout` in seconds (at most 600), and also fails open on a JSON-RPC error reply, a malformed reply, or `ask`. The plugin therefore sends its own `timeout` and denies before it runs out (see README).

## Open items

- A real slow approval against live grok. The fake honours the group `timeout` and fails open like grok does, and the tests show valet denies first; on live grok it was not exercised, because valet's `tool.call` gate answers without asking today.
- `auto_compact_started` / `_failed` / `_cancelled` shapes (names from the binary only).
- Image prompts (advertised, not sent).
- Whether two sessions in one process share MCP servers by name. The plugin names each session's server `valet-<sessionId>` so it can't matter.
- Subagent updates (`spawn_subagent`): not exercised, so whether child text is mixed into the reply is unknown.
- The "unified" grok channel, which may change all of the above.
