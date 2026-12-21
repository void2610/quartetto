import { expect, it } from "vitest";
import { runnerPollDelayMs } from "../runner/cadence.js";

it("keeps completed status polling on a start-to-start rhythm without overlapping polls", () => {
  expect(runnerPollDelayMs(0, "enabled", true)).toBe(15_000);
  expect(runnerPollDelayMs(4_000, "enabled", true)).toBe(11_000);
  expect(40_000 + runnerPollDelayMs(40_000, "enabled", true)).toBe(41_000);
  expect(runnerPollDelayMs(40_000, "enabled", false)).toBe(15_000);
  expect(runnerPollDelayMs(40_000, "disabled", true)).toBe(15_000);
  expect(runnerPollDelayMs(40_000, "pending", true)).toBe(5_000);
});
