import { expect, it, vi } from "vitest";
import { createPollTiming } from "../runner/poll-timing.js";

it("reports slow Muse cycles without task data and bounds recurring log volume", () => {
  const write = vi.fn();
  const slow = createPollTiming(write);
  slow(20_000, 20_000, 1, 12_000);
  slow(70_000, 50_000, 0, 0);
  expect(write).not.toHaveBeenCalled();
  slow(115_000, 45_000, 2, 40_000);
  expect(write).toHaveBeenCalledOnce();
  expect(write).toHaveBeenLastCalledWith(
    "[muse_poll_slow] poll_ms=45000 muse_status_reads=2 muse_status_ms=40000 other_ms=5000",
  );
  slow(200_000, 56_000, 1, 10_000);
  expect(write).toHaveBeenCalledOnce();
  slow(415_000, 56_000, 1, 10_000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(
    "[muse_poll_slow] poll_ms=56000 muse_status_reads=1 muse_status_ms=10000 other_ms=46000",
  );
});
