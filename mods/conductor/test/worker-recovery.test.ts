import { expect, it } from "vitest";
import { recoveryFor } from "../src/worker-recovery.js";
it("対話中の復旧はその操作に対応した Worker だけに限る", () => {
  const thread = recoveryFor("muse");
  expect(thread.skipResting).toBe(true);
  expect(thread.nudge?.text(10)).toContain("10");
  expect(thread.recover).toBeDefined();
  for (const kind of [
    undefined,
    "unknown",
    "codex",
    "antigravity",
    "claude-api",
    "claude-local",
    "claude-cloud",
  ]) {
    expect(recoveryFor(kind)).toEqual({ skipResting: false });
  }
});
