// Run の遷移表、SLOT、終了状態 (6.5)

export const RUN_STATUSES = [
  "queued",
  "starting",
  "running",
  "waiting_input",
  "review_ready",
  "done",
  "failed",
  "cancelled",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

/** 終了状態。ここからは遷移できない */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "done",
  "failed",
  "cancelled",
]);

/** 枠 (同時実行の上限) を使う状態 (S-03) */
export const SLOT_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(["starting", "running"]);

export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ["starting", "running", "failed", "cancelled"],
  starting: ["running", "failed", "cancelled"],
  running: ["waiting_input", "review_ready", "done", "failed", "cancelled"],
  waiting_input: ["running", "failed", "cancelled"],
  review_ready: ["running", "done", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

export function isRunStatus(value: string): value is RunStatus {
  return (RUN_STATUSES as readonly string[]).includes(value);
}

export function canRunTransition(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function usesSlot(status: RunStatus): boolean {
  return SLOT_RUN_STATUSES.has(status);
}
