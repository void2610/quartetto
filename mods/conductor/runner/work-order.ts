// Preserve shutdown/control and terminal-report priority, then admit queued
// work before a routine provider observation can block the rest of the pass.
export async function runRunnerWork<Row>(
  owned: Row[],
  queued: string[],
  steps: {
    urgent(row: Row): boolean;
    observe(row: Row): Promise<void>;
    claim(key: string): Promise<void>;
    canClaim(): boolean;
    signal?: AbortSignal;
  },
) {
  const routine: Row[] = [];
  for (const row of owned) {
    if (steps.signal?.aborted) return;
    if (steps.urgent(row)) await steps.observe(row);
    else routine.push(row);
  }
  for (const key of new Set(queued)) {
    if (steps.signal?.aborted || !steps.canClaim()) break;
    // After claiming, keep going until the Runner has recorded the launch.
    await steps.claim(key);
  }
  for (const row of routine) {
    if (steps.signal?.aborted) return;
    await steps.observe(row);
  }
}
