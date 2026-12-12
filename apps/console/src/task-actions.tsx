import type { ConsoleSnapshot, ConsoleTaskItem } from "@quartetto/core/pure/console";
import { Activity, ArrowUp, Check, Reply, Square } from "lucide-react";
import * as React from "react";
import { DeliveryStateIcon } from "./delivery-state.js";
import { useTaskResult } from "./task-results.js";
import {
  type TaskGoSent,
  type TaskNoteSent,
  type TaskWorkerSent,
  type WorkerAction,
  formatHm,
  taskGoSentLabel,
  taskNoteSentLabel,
  taskWorkerButtonLabel,
  taskWorkerLocked,
  taskWorkerSentLabel,
} from "./view.js";

/** 担当の欄の「現状確認」「止める」: mod の返事が会話に届くまで押せなくする */
export function TaskWorkerButtons({
  taskId,
  canStop,
  conversation,
}: {
  taskId: string;
  canStop: boolean;
  conversation: ConsoleSnapshot["conversation"];
}) {
  const [sent, setSent] = React.useState<Partial<Record<WorkerAction, TaskWorkerSent>>>({});
  useTaskResult("worker", taskId, (detail) => {
    setSent((cur) => ({ ...cur, [detail.action]: detail }));
  });
  const actions: WorkerAction[] = canStop ? ["check", "stop"] : ["check"];
  const lines = actions.flatMap((action) => {
    const s = sent[action];
    if (!s) return [];
    const locked = taskWorkerLocked(s, conversation ?? []);
    return s.state === "failed" || locked ? [s] : [];
  });
  return (
    <>
      <fieldset className="owner-buttons" aria-label="作業の操作">
        {actions.map((action) => {
          const locked = taskWorkerLocked(sent[action], conversation ?? []);
          return (
            <button
              key={action}
              type="button"
              className={`owner-btn${action === "stop" ? " danger" : ""}`}
              data-action={action}
              data-ref={taskId}
              disabled={locked}
            >
              {action === "stop" ? <Square size={18} /> : <Activity size={18} />}
              {taskWorkerButtonLabel(action, locked)}
            </button>
          );
        })}
      </fieldset>
      {lines.map((s) => (
        <output
          key={s.action}
          className={`task-note-sent${s.state === "failed" ? " is-failed" : ""}`}
          data-worker-sent={s.action}
        >
          {taskWorkerSentLabel(s)}
        </output>
      ))}
    </>
  );
}

/** 判断待ちタスクの操作 (WorkPanel.dc.html)。主は「済んだ」、副は「返信」、その他は「…」 */
export function WaitingTaskActions({
  task,
  menu,
}: { task: ConsoleTaskItem; menu: React.ReactNode }) {
  const [replyOpen, setReplyOpen] = React.useState(false);
  const [sent, setSent] = React.useState<(TaskNoteSent & { at: Date }) | null>(null);
  // 送った直後に欄を閉じて結果を出す。何も変わらないと人間が同じ返信を何度も送ってしまう
  useTaskResult("note", task.id, (detail) => {
    setSent({ ...detail, at: new Date() });
    if (detail.state !== "failed") setReplyOpen(false);
  });
  const [goSent, setGoSent] = React.useState<TaskGoSent | null>(null);
  useTaskResult("go", task.id, setGoSent);
  const goLocked = goSent !== null && goSent.state !== "failed";
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const focusInput = React.useCallback(() => {
    window.setTimeout(() => inputRef.current?.focus(), 50);
  }, []);
  // CN-27: タスクのメニューの「返事を書く」でその場の入力欄を開く
  React.useEffect(() => {
    const onReply = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== task.id) return;
      setReplyOpen(true);
      focusInput();
    };
    window.addEventListener("qt-task-reply", onReply);
    return () => window.removeEventListener("qt-task-reply", onReply);
  }, [task.id, focusInput]);
  const doneLabel = typeof task.data?.done_label === "string" ? task.data.done_label : "済んだ";
  return (
    <>
      <div className="panel-actions">
        <button
          type="button"
          className="btn-primary"
          data-action="go"
          data-ref={task.id}
          data-text={doneLabel}
          disabled={goLocked}
        >
          <Check size={16} />
          {goLocked ? "伝えました" : doneLabel}
        </button>
        <button
          type="button"
          className={`btn-secondary${replyOpen ? " is-pressed" : ""}`}
          aria-pressed={replyOpen}
          data-action="task-note-open"
          data-ref={task.id}
          onClick={() => {
            if (!replyOpen) focusInput();
            setReplyOpen(!replyOpen);
          }}
        >
          <Reply size={16} />
          返信
        </button>
        {menu}
      </div>
      {replyOpen ? (
        <form className="panel-reply" onSubmit={(e) => e.preventDefault()}>
          <textarea
            ref={inputRef}
            rows={1}
            data-task-note-input={task.id}
            placeholder="返信を書く"
            aria-label="返信を書く"
          />
          <button
            type="button"
            className="panel-reply-send"
            aria-label="返信を送る"
            data-action="task-note"
            data-ref={task.id}
          >
            <ArrowUp size={16} strokeWidth={2.2} />
          </button>
        </form>
      ) : null}
      {goSent ? (
        <output className={`task-note-sent${goSent.state === "failed" ? " is-failed" : ""}`}>
          {taskGoSentLabel(goSent)}
        </output>
      ) : null}
      {sent && sent.state !== "failed" ? (
        <div className="panel-ask panel-reply-sent" data-task-note-sent={task.id}>
          <span className="panel-ask-label">あなたの返信</span>
          <span className="panel-ask-text">{sent.text}</span>
          {sent.state === "sent" ? (
            <span className="panel-reply-state is-delivered">
              <DeliveryStateIcon kind="delivered" label="Conductor に届きました" />
              {`Conductor に届きました · ${formatHm(sent.at.toISOString())}`}
            </span>
          ) : (
            <span className="panel-reply-state">
              <DeliveryStateIcon kind="sending" label="送っています" />
              送っています
            </span>
          )}
        </div>
      ) : null}
      {sent?.state === "failed" ? (
        <output className="task-note-sent is-failed">{taskNoteSentLabel(sent)}</output>
      ) : null}
    </>
  );
}
