// Task の状態規則 (6.4)

export const TASK_STATUSES = [
  "open",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

/**
 * T-02: done と cancelled からは open にだけ戻せる (再開)。
 * それ以外の状態どうしは自由に変更できる。
 */
export function canTaskTransition(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true;
  if (from === "done" || from === "cancelled") return to === "open";
  return true;
}
