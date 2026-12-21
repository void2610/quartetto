/** 人の判断を待つタスクと保留中のタスクは、作業場所を残す。 */
export function preservesWorkspace(task: {
  data?: { waiting_on?: string | null } | null;
}): boolean {
  const waitingOn = task.data?.waiting_on;
  return waitingOn === "human" || waitingOn === "hold";
}
