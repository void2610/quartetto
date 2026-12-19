import { setTimeout as sleep } from "node:timers/promises";

export type RunnerMode = "enabled" | "pending" | "disabled";
type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

async function wait(ms: number, signal: AbortSignal) {
  await sleep(ms, undefined, { signal }).catch((error) => {
    if (!signal.aborted) throw error;
  });
}

// A slow Worker cannot expire the Runner's workspace check. Only this loop
// invokes the managed check; it never opens the outbox or claims a lease.
export function startManagedHeartbeat(
  check: () => Promise<RunnerMode>,
  signal: AbortSignal,
  onError: (error: unknown) => void,
  pause: Wait = wait,
) {
  let mode: RunnerMode | undefined;
  let failed = false;
  let checking = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const done = (async () => {
    while (!signal.aborted) {
      checking = true;
      try {
        mode = await check();
        failed = false;
      } catch (error) {
        failed = true;
        if (!signal.aborted) onError(error);
      } finally {
        checking = false;
        markStarted();
      }
      if (!signal.aborted)
        await pause(mode === "enabled" || mode === "pending" ? 5_000 : 15_000, signal);
    }
    markStarted();
  })();
  return {
    started,
    done,
    mode: () => mode,
    failed: () => failed,
    canClaim: () => !signal.aborted && !failed && !checking && mode === "enabled",
    canObserve: () => !signal.aborted && (mode === "enabled" || (failed && !mode)),
  };
}
