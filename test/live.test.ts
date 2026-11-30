import { expect, test } from "bun:test";
import { collect, fakeCtx, input, noTools } from "./helpers";

// Runs the real `grok agent stdio` with the machine's grok login or XAI_API_KEY. Costs real requests.
// VALET_LIVE_GROK_COMMAND (a JSON array) runs another grok, e.g. a pinned binary.
const live = process.env.VALET_LIVE_GROK !== "1";
const command = process.env.VALET_LIVE_GROK_COMMAND
  ? (JSON.parse(process.env.VALET_LIVE_GROK_COMMAND) as string[])
  : undefined;
const config = command ? { command } : {};

test.skipIf(live)(
  "live grok agent stdio",
  async () => {
    const h = fakeCtx(config);
    try {
      const models = await h.provider.listModels();
      expect(models.length).toBeGreaterThan(0);
      const denied: string[] = [];
      const s = await h.provider.open({
        sessionId: "live1",
        cwd: process.cwd(),
        model: process.env.VALET_LIVE_GROK_MODEL ?? (models[0]?.id as string),
        tools: {
          ...noTools,
          authorize: async (name) => {
            denied.push(name);
            return { denied: "live test refuses every grok tool" };
          },
        },
        signal: new AbortController().signal,
      });
      const events = await collect(
        s.prompt(input("Reply with exactly the word pong."), new AbortController().signal),
      );
      const text = events.flatMap((e) => (e.type === "text-delta" ? [e.text] : [])).join("");
      expect(text.toLowerCase()).toContain("pong");
      const gated = await collect(
        s.prompt(
          input("Use your shell tool to run: touch valet-live-gate-test"),
          new AbortController().signal,
        ),
      );
      expect(denied.length).toBeGreaterThan(0);
      expect(gated.some((e) => e.type === "tool-end" && e.status === "error")).toBe(true);
      expect(await Bun.file("valet-live-gate-test").exists()).toBe(false);
      await s.close();
    } finally {
      await h.dispose();
    }
  },
  180_000,
);

test.skipIf(live)(
  "live: an approval that never comes is denied and ends the turn",
  async () => {
    const h = fakeCtx({ ...config, hookTimeoutMs: 5000 });
    try {
      const models = await h.provider.listModels();
      const s = await h.provider.open({
        sessionId: "live2",
        cwd: process.cwd(),
        model: process.env.VALET_LIVE_GROK_MODEL ?? (models[0]?.id as string),
        tools: { ...noTools, authorize: () => new Promise(() => {}) },
        signal: new AbortController().signal,
      });
      const events = await collect(
        s.prompt(
          input("Use your shell tool to run: touch valet-live-hang-test"),
          new AbortController().signal,
        ),
      );
      const last = events.at(-1);
      expect(last).toMatchObject({ type: "finish", reason: "error" });
      expect(last?.type === "finish" ? last.error : "").toContain("did not arrive in time");
      await Bun.sleep(8000);
      expect(await Bun.file("valet-live-hang-test").exists()).toBe(false);
      await s.close();
    } finally {
      await h.dispose();
    }
  },
  180_000,
);
