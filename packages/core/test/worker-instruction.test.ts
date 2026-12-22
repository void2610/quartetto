import { expect, it } from "vitest";
import { WORKER_PROFILES } from "../src/pure/agent-catalog.js";
import { workerLabels } from "../src/pure/agents-hosts.js";
import { canDeliverInstruction, instructionTiming } from "../src/pure/worker-instruction.js";

it.each(Object.entries(WORKER_PROFILES))(
  "%s の入力のタイミングが共通の判定と一致する",
  (kind, profile) => {
    expect(instructionTiming(kind)).toBe(profile.send);
    const labels = workerLabels({ kind, abilities: [] }, { labels: ["send:midway"] });
    expect(labels.includes("send:midway")).toBe(profile.send === "midway");
    expect(instructionTiming(kind, undefined, { run_dir: "/work" })).toBe(
      profile.session === "cli" ? "after_turn" : profile.send,
    );
    expect(instructionTiming(kind, undefined, { run_dir: "/work", live_input: true })).toBe(
      profile.send,
    );
    expect(canDeliverInstruction(profile.send, "working")).toBe(profile.send === "midway");
    expect(canDeliverInstruction(profile.send, "needs_input")).toBe(true);
    expect(canDeliverInstruction(profile.send, "finished")).toBe(true);
    expect(canDeliverInstruction(profile.send, "usage_limited")).toBe(false);
  },
);
