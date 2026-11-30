# valet-grok-build

inference@1 agent provider grok-build over grok agent stdio (ACP).

Rules for this repo. The contract lives in `../valet-core`.

- Runtime: Bun 1.4.4 (`~/.npm-global/bin/bun`). Strict TypeScript.
- Contract: `../valet-core/docs/ARCHITECTURE.md` is normative. Read it and the SDK types in `../valet-core/packages/sdk/src/*.ts` before coding. Do not guess signatures. Don't edit the spec unless the human tells you to.
- Imports: only `@valethq/sdk`, this plugin's own dependencies, and `node:*` / `bun:*`. Never import `@valethq/core`, another plugin, or any `../valet-*` path.
- grok's protocol: read `SPIKE.md` first. Message shapes in `test/fixtures/fake-grok.ts` come from live captures; change them only from a new capture.
- No private APIs: no `ctx.internal`, no core-only hooks, no bypass flags.
- Dependencies: none at runtime beyond `@valethq/sdk`. The `grok` CLI is found on `PATH`.
- Tests live in `test/`. The live test runs only with `VALET_LIVE_GROK=1` and costs real requests.
- Checks, all green before you finish: `bun run typecheck`, `bun run lint` (auto-fix with `bunx biome check --write .`), `bun test`.
- Small files named after what they hold. Minimal comments. No dead code. Add a one-line `// spec-gap:` comment where the spec is silent.
- Git: commit when the work is finished and the checks pass. Don't push unless asked. Author and committer rules are in `../AGENTS.md`.
