import { expect, test } from "bun:test";
import { collect, fakeCtx, input, noTools } from "./helpers";

// Runs the real `grok agent stdio` with the machine's grok login or XAI_API_KEY. Costs real requests.
test.skipIf(process.env.VALET_LIVE_GROK !== "1")(
  "live grok agent stdio",
  async () => {
    const h = fakeCtx({});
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
