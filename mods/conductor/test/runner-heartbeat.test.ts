import { RUNNER_HEALTH_TTL_MS } from "@quartetto/core/pure/runner-setup";
import { expect, it } from "vitest";
import { type RunnerMode, startManagedHeartbeat } from "../runner/heartbeat.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function clock() {
  let tick = deferred<void>();
  let elapsed = 0;
  return {
    now: () => elapsed,
    pause: (ms: number, signal: AbortSignal) => {
      elapsed += ms;
      const next = tick;
      const abort = () => next.resolve(undefined);
      signal.addEventListener("abort", abort, { once: true });
      return next.promise.finally(() => signal.removeEventListener("abort", abort));
    },
    async step() {
      const previous = tick;
      tick = deferred<void>();
      previous.resolve(undefined);
      // Flush the pause continuation and the settled check.
      for (let n = 0; n < 8; n++) await Promise.resolve();
    },
  };
}

it("Worker の照会が Runner の有効期限より長く止まっても検査を更新する", async () => {
  const stop = new AbortController();
  const time = clock();
  const poll = deferred<void>();
  let observing = true;
  const worker = poll.promise.then(() => {
    observing = false;
  });
  let renewedAt = 0;
  const renewed: number[] = [];
  const health = startManagedHeartbeat(
    async () => {
      // Match managedRunner's existing 60-second publication cadence.
      if (!renewed.length || time.now() - renewedAt >= 60_000) {
        renewedAt = time.now();
        renewed.push(renewedAt);
      }
      return "enabled";
    },
    stop.signal,
    (error) => {
      throw error;
    },
    time.pause,
  );
  try {
    await health.started;
    for (let n = 0; n < 40; n++) {
      await time.step();
      expect(time.now() - renewedAt).toBeLessThan(RUNNER_HEALTH_TTL_MS);
      expect(health.canClaim()).toBe(true);
    }
    expect(time.now()).toBeGreaterThan(RUNNER_HEALTH_TTL_MS);
    expect(renewed).toEqual([0, 60_000, 120_000, 180_000]);
    expect(observing).toBe(true);
  } finally {
    stop.abort();
    poll.resolve(undefined);
    await Promise.all([health.done, worker]);
  }
});

it("未確認・失敗・承認待ち・無効・終了時に引き受けず、検査を重ねない", async () => {
  const stop = new AbortController();
  const time = clock();
  const pending = deferred<RunnerMode>();
  const sequence: Array<RunnerMode | Error | Promise<RunnerMode>> = [
    pending.promise,
    "enabled",
    new Error("unavailable"),
    "pending",
    "disabled",
    "enabled",
  ];
  const errors: unknown[] = [];
  let checks = 0;
  const health = startManagedHeartbeat(
    async () => {
      const next = sequence[checks++];
      if (next instanceof Error) throw next;
      if (!next) throw new Error("unexpected health check");
      return next;
    },
    stop.signal,
    (error) => errors.push(error),
    time.pause,
  );
  try {
    expect(health.canClaim()).toBe(false);
    await time.step();
    expect(checks).toBe(1);
    pending.resolve("enabled");
    await health.started;
    expect(health.canClaim()).toBe(true);
    await time.step();
    expect(health.canClaim()).toBe(true);
    await time.step();
    expect(health.failed()).toBe(true);
    expect(health.canObserve()).toBe(true);
    expect(health.canClaim()).toBe(false);
    expect(errors).toHaveLength(1);
    await time.step();
    expect(health.mode()).toBe("pending");
    expect(health.canObserve()).toBe(false);
    expect(health.canClaim()).toBe(false);
    await time.step();
    expect(health.mode()).toBe("disabled");
    expect(health.canObserve()).toBe(false);
    expect(health.canClaim()).toBe(false);
    await time.step();
    expect(health.canClaim()).toBe(true);
  } finally {
    stop.abort();
    await health.done;
    expect(health.canClaim()).toBe(false);
  }
});
