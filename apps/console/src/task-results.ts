import * as React from "react";
import type { TaskGoSent, TaskNoteSent, TaskWorkerSent } from "./view.js";

interface TaskResults {
  note: TaskNoteSent;
  go: TaskGoSent;
  worker: TaskWorkerSent;
}

export function notifyTaskResult<K extends keyof TaskResults>(
  kind: K,
  ref: string,
  detail: TaskResults[K],
): void {
  window.dispatchEvent(new CustomEvent(`qt-task-${kind}-sent`, { detail: { ...detail, ref } }));
}

/** 同じ操作を別のタスクでも受け付けるので、結果は依頼元のタスクにだけ返す */
export function useTaskResult<K extends keyof TaskResults>(
  kind: K,
  ref: string,
  apply: (detail: TaskResults[K]) => void,
) {
  React.useEffect(() => {
    const event = `qt-task-${kind}-sent`;
    const receive = (e: Event) => {
      const detail = (e as CustomEvent<TaskResults[K] & { ref: string }>).detail;
      if (detail?.ref === ref) apply(detail);
    };
    window.addEventListener(event, receive);
    return () => window.removeEventListener(event, receive);
  }, [kind, ref, apply]);
}
