# valet-grok-build

`inference@1` agent provider `grok-build`, built on the Grok Build TUI's ACP server (`grok agent stdio`, JSON-RPC over stdio).

A [valet](https://github.com/valethq/valet-core) plugin. Imports `@valethq/sdk` only. It runs the `grok` CLI that is installed on the machine, so it works with a free grok.com login and needs no Cursor plan. `SPIKE.md` holds what was measured against grok 1.0.96.

## Auth

Sign in once with `grok login` (`grok login --device-auth` over SSH). The plugin starts grok with that login. To use an xAI API key instead, set the API key setting (`~/.valet/secrets/xai_api_key`, then the `XAI_API_KEY` environment variable); it reaches grok as `XAI_API_KEY`.

## How it works

- One long-lived `grok --no-auto-update agent stdio` child serves every session, with `GROK_DISABLE_AUTOUPDATER=1`. If it exits, the turn in flight finishes with an error and the next one starts a new child (with backoff) and resumes the session.
- `open()` creates a grok session (`session/new`) or reattaches one (`session/resume`, which does not replay history). The grok session id is stored as `resumeId`. A resume that fails reseeds with a fresh session, so valet sends the preamble again. If grok loses a session mid-session (the child restarted and the resume fails), a new session takes its place, its id is stored, and the next turn sends valet's `reseed` content.
- Models and effort are grok's ACP config options `model` and `reasoning_effort`. `listModels` reads grok's model list (context window, efforts lowest first). The default effort is the one grok runs when none is picked (`[models] default_reasoning_effort` in `~/.grok/config.toml`), and an unset effort leaves it alone.
- Abort sends `session/cancel`; the child stays up. `compact()` sends `/compact`, which takes no instructions.
- Idle sessions are closed (`session/close`) after `idleCloseMs` and resumed by the next prompt.

## Events

| grok update                                       | valet `AgentEvent`                                                      |
| ------------------------------------------------- | ----------------------------------------------------------------------- |
| `agent_message_chunk`                             | `text-delta`                                                            |
| `agent_thought_chunk`                             | `reasoning-delta`                                                       |
| `tool_call` / `tool_call_update`                  | `tool-start`, `tool-update` (running, output), `tool-end` (+ exit code) |
| `use_tool` calls (MCP)                            | named after the MCP tool, output from `rawOutput.output`                |
| `auto_compact_started` / `_completed` / `_failed` | `compaction-start` / `compaction-end`                                   |
| `retry_state` (retrying)                          | `notice` warning                                                        |
| prompt result                                     | `usage` (context fill, turn tokens) and `finish`                        |

## Tool gating

grok's ACP agent only asks the client (`session/request_permission`) when its own policy says ask, and local allow rules (including ones grok imports from `~/.claude/settings.json`) can skip that silently (see `SPIKE.md`). So the plugin registers a grok client hook on every session: grok sends `_x.ai/hooks/run` before each tool call and valet answers it.

- Every grok built-in tool goes through valet's `tool.call` gate (`ToolSurface.authorize`). A denial blocks the call before it runs. grok can't take a rewritten input, so a policy that rewrites one is refused.
- `denyTools` names grok tools valet always refuses, e.g. `run_terminal_command`.
- Valet's own tools reach grok over MCP as `valet-<sessionId>`. Their calls skip the hook, because `ToolSurface.call` gates them; another session's server name does not.
- grok fails the hook **open** (runs the call) when it times out, gets an error reply, or loses the transport. The plugin closes that gap itself: it registers the hook with an explicit timeout (`hookTimeoutMs`, default 2 min, grok caps it at 10 min), answers `deny` a little before that runs out (5 s, or a quarter of a short timeout), sends `session/cancel`, and ends the turn with an error. A gate that throws is answered as a deny, never as an error. If the deny can't be written to grok, the turn is cancelled and ends with an error.
- Set `gateTools` to `false` to let grok run its tools unchecked.

## Config

Settings are this plugin's config (`plugins.valet-grok-build.config`). The UI edits them through core.

| Key             | Meaning                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`        | Optional xAI API key (`${secret:xai_api_key}`), passed as `XAI_API_KEY`. Needs a restart.                                                               |
| `gateTools`     | Default `true`. Ask valet's gate before every grok tool call. Applies to sessions opened after.                                                         |
| `hookTimeoutMs` | Default 120000 (5000 to 600000). How long grok waits for the gate. valet denies and ends the turn before it runs out. Applies to sessions opened after. |
| `denyTools`     | grok tool names valet always refuses.                                                                                                                   |
| `idleCloseMs`   | Default 900000; `0` never closes.                                                                                                                       |
| `utilityModel`  | `{ model, effort }` for side jobs such as naming sessions. Unset (the default) turns them off.                                                          |
| `command`       | ACP child command. Default `["grok", "--no-auto-update", "agent", "stdio"]`. Needs a restart.                                                           |

## Tests

`bun test` runs against a fake grok (`test/fixtures/fake-grok.ts`) whose message shapes were captured from grok 1.0.96. A live test against the real `grok` is skipped unless `VALET_LIVE_GROK=1`; `VALET_LIVE_GROK_MODEL` picks the model. It sends two prompts, checks the reply, and checks that a shell call is refused by the gate. A second live test leaves an approval hanging with `hookTimeoutMs: 5000` and checks that valet denies it and ends the turn before grok would run it. `VALET_LIVE_GROK_COMMAND` (a JSON array) runs another grok binary.
