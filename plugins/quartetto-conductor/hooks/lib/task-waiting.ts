/** 人間を待つもの (知らせが拾う) と人間が止めたもの (人間が言うまで触らない)。Conductor は起こさず、その作業の場も片付けない */
export function waitsOutsideConductor(task: {
  data?: { waiting_on?: string | null } | null;
}): boolean {
  const waitingOn = task.data?.waiting_on;
  return waitingOn === "human" || waitingOn === "hold";
}
