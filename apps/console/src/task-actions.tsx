import type { ConsoleTaskItem } from "@quartetto/core/pure/console";
import { LoaderCircle, Undo2 } from "lucide-react";
import * as React from "react";
import type { AppProps } from "./app-props.js";

/** 中断したタスクを未着手に戻す操作 */
export function TaskActions({
  task,
  running,
  onReopenTask,
}: {
  task: ConsoleTaskItem;
  running: boolean;
} & Pick<AppProps, "onReopenTask">) {
  const lock = React.useRef(false);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (running || task.status !== "interrupted" || !onReopenTask) return null;
  const reopen = async () => {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError(null);
    try {
      await onReopenTask(task.id, task.updated_at);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "更新できませんでした。もう一度お試しください。",
      );
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  return (
    <section className="qt-action-block" aria-label="中断した作業">
      <article className="qt-manual">
        <div>
          <h3>このタスクは中断しています</h3>
          <p>未着手に戻すと、MCP から次の Worker を依頼できます。</p>
          {error && <p role="alert">{error}</p>}
        </div>
        <button type="button" disabled={pending} onClick={() => void reopen()}>
          {pending ? <LoaderCircle className="spin" size={16} /> : <Undo2 size={16} />}
          未着手に戻す
        </button>
      </article>
    </section>
  );
}
