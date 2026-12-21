import {
  type ConsoleAgendaItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  isWaitingOnHuman,
  routeHash,
  taskHumanAction,
  taskSummary,
  taskWhyHuman,
} from "@quartetto/core/pure/console";
import { ArrowUpRight, Check, CircleHelp, LoaderCircle, Undo2 } from "lucide-react";
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { AttachmentImages } from "./attachments.js";
import { parseDecisionContent } from "./decision-content.js";
import { Markdown } from "./markdown.js";

function useSubmission() {
  const lock = React.useRef(false);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const run = async (submit: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError(null);
    try {
      await submit();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "更新できませんでした。もう一度お試しください。",
      );
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  return { pending, error, run };
}

export function Question({
  item,
  onAnswer,
  showTask = true,
}: {
  item: ConsoleAgendaItem;
  onAnswer?: AppProps["onAnswerQuestion"];
  showTask?: boolean;
}) {
  const { pending, error, run } = useSubmission();
  const { projectName, question, supplement } = parseDecisionContent(item.content);
  const answered = item.status === "done";
  const choose = (option: string | null) => {
    if (onAnswer) void run(() => onAnswer(item.id, item.updated_at, option));
  };
  return (
    <article className="qt-question" aria-busy={pending}>
      <header>
        <span>
          <CircleHelp size={15} />
          {projectName || "判断待ち"}
        </span>
        {showTask && item.ref?.startsWith("tsk_") && (
          <a href={routeHash({ kind: "task", taskId: item.ref })}>
            タスクを開く
            <ArrowUpRight size={14} />
          </a>
        )}
      </header>
      <h3>{question}</h3>
      {supplement && <Markdown>{supplement}</Markdown>}
      <AttachmentImages attachments={item.attachments} className="qt-question-images" />
      {answered ? (
        <div className="qt-question-answered">
          <span>{item.resolution?.answer ?? "回答済み"}</span>
          {onAnswer && (
            <button type="button" onClick={() => choose(null)} disabled={pending}>
              <Undo2 size={14} />
              回答を取り消す
            </button>
          )}
        </div>
      ) : (
        <fieldset className="qt-choices" aria-label={question}>
          {item.options.map((option, index) => (
            <button
              key={`${index}:${option}`}
              type="button"
              onClick={() => choose(option)}
              disabled={!onAnswer || pending}
            >
              {option}
            </button>
          ))}
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}

export function TaskActions({
  task,
  snapshot,
  running,
  onReopenTask,
  onCompleteHumanTask,
  onAnswerQuestion,
}: {
  task: ConsoleTaskItem;
  snapshot: ConsoleSnapshot;
  running: boolean;
} & Pick<AppProps, "onReopenTask" | "onCompleteHumanTask" | "onAnswerQuestion">) {
  const { pending, error, run } = useSubmission();
  const questions = snapshot.agenda.filter(
    (item) => item.kind === "question_to_human" && item.status === "open" && item.ref === task.id,
  );
  const manual = isWaitingOnHuman(task);
  if (!manual && !questions.length) {
    if (running || task.status !== "interrupted" || !onReopenTask) return null;
    return (
      <section className="qt-action-block" aria-label="中断した作業">
        <article className="qt-manual">
          <div>
            <h3>このタスクは中断しています</h3>
            <p>未着手に戻すと、MCP から次の Worker を依頼できます。</p>
            {error && <p role="alert">{error}</p>}
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={() => void run(() => onReopenTask(task.id, task.updated_at))}
          >
            {pending ? <LoaderCircle className="spin" size={16} /> : <Undo2 size={16} />}
            未着手に戻す
          </button>
        </article>
      </section>
    );
  }
  const action = taskHumanAction(task.data);
  const reason = taskWhyHuman(task.data);
  const canComplete = !!(action || reason) && !questions.length && !running;
  return (
    <section className="qt-action-block" aria-label="要対応">
      {questions.map((item) => (
        <Question key={item.id} item={item} onAnswer={onAnswerQuestion} showTask={false} />
      ))}
      {manual && (
        <article className="qt-manual">
          <div>
            <h3>{action ?? taskSummary(task.data) ?? "作業の確認"}</h3>
            {reason && <p>{reason}</p>}
            {questions.length > 0 && <p>質問に回答すると作業の完了を記録できます。</p>}
            {error && <p role="alert">{error}</p>}
          </div>
          {canComplete && onCompleteHumanTask && (
            <button
              type="button"
              disabled={pending}
              onClick={() => void run(() => onCompleteHumanTask(task.id, task.updated_at))}
            >
              {pending ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}
              作業を完了にする
            </button>
          )}
        </article>
      )}
    </section>
  );
}
