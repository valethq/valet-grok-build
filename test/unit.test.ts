import { expect, test } from "bun:test";
import { hookDeadline } from "../src/acp";
import { mapStop, mapUpdate, newUpdateState } from "../src/events";
import { effortValue, toModelInfos } from "../src/models";

test("maps grok's stop reasons", () => {
  expect(mapStop("end_turn")).toEqual({ reason: "stop" });
  expect(mapStop("cancelled")).toEqual({ reason: "cancelled" });
  expect(mapStop("max_tokens")).toEqual({ reason: "length" });
  expect(mapStop("max_turn_requests")).toEqual({ reason: "length" });
  expect(mapStop("refusal")).toEqual({ reason: "error", error: "stop reason: refusal" });
});

test("ignores grok's bookkeeping updates", () => {
  const state = newUpdateState();
  for (const sessionUpdate of [
    "available_commands_update",
    "session_info_update",
    "pending_interaction",
    "interaction_resolved",
    "response_completed",
    "turn_completed",
    "hook_annotation",
  ])
    expect(mapUpdate({ sessionUpdate }, state)).toEqual([]);
});

test("an exhausted retry is left to the turn's error", () => {
  expect(mapUpdate({ sessionUpdate: "retry_state", type: "exhausted" }, newUpdateState())).toEqual([]);
});

test("an effort is sent only when the model offers it", () => {
  expect(effortValue({ effort: "high" }, ["low", "high"])).toBe("high");
  expect(effortValue({ effort: "max" }, ["low", "high"])).toBeUndefined();
  expect(effortValue({}, ["low", "high"])).toBeUndefined();
});

test("a model list without models is empty", () => {
  expect(toModelInfos(undefined, true)).toEqual([]);
  expect(toModelInfos({ availableModels: [{ name: "no id" }] }, true)).toEqual([]);
});

test("valet answers a tool check before grok's hook timeout runs out", () => {
  expect(hookDeadline(120_000)).toBe(115_000);
  expect(hookDeadline(5_000)).toBe(3_750);
});
