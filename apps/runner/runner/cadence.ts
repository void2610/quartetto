// Count a successful observation cycle toward its 15-second interval; never overlap cycles.
export function runnerPollDelayMs(
  elapsedMs: number,
  mode: string | undefined,
  successful: boolean,
  empty = false,
): number {
  if (mode === "pending") return 5_000;
  if (mode !== "enabled" || !successful) return 15_000;
  // 仕事も担当も無い周期の次だけ間隔を延ばす。停止・追加指示は owned があるので遅れない
  const interval = empty ? 25_000 : 15_000;
  // Give the host a breather after a cycle that already exceeded the interval.
  return Math.max(1_000, interval - elapsedMs);
}
