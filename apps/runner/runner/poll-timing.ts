// Only emit aggregate timing for slow cycles involving Muse. No task content, IDs or URLs.
export function createPollTiming(write: (line: string) => void = console.warn) {
  let lastWarning: number | undefined;
  return (now: number, elapsed: number, museReads: number, museStatus: number) => {
    if (elapsed < 44_000 || museReads === 0) return;
    if (lastWarning !== undefined && now - lastWarning < 300_000) return;
    lastWarning = now;
    write(
      `[muse_poll_slow] poll_ms=${Math.round(elapsed)} muse_status_reads=${museReads} muse_status_ms=${Math.round(museStatus)} other_ms=${Math.round(Math.max(0, elapsed - museStatus))}`,
    );
  };
}
