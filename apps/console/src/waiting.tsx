import {
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  routeHash,
  taskHumanAction,
  taskHumanWhereLabel,
  taskSummary,
  taskWhyHuman,
} from "@quartetto/core/pure/console";
import { CircleHelp, UserRound } from "lucide-react";
import { taskMenuItems } from "./action-menus.js";
import type { AppProps } from "./app-props.js";
import { CtxTarget } from "./context-menu.js";
import { FoldedNotes } from "./full-text.js";
import { ProjectMark } from "./project-mark.js";
import { Question } from "./task-actions.js";
import type { ConsoleViewModel } from "./view.js";
import { projectDisplayName, relativeText } from "./view.js";
import { WorkerQuestion } from "./worker-question.js";

/** 要対応の節の見出し (判断・作業)。件数は入口・タブの数と同じ選び方で数えたもの */
function WaitingSectionHead({ label, count }: { label: string; count: number }) {
  return (
    <div className="waiting-section-head" data-waiting-section={label}>
      <span className="waiting-section-icon" aria-hidden="true">
        {label === "作業" ? (
          <UserRound size={14} strokeWidth={2} />
        ) : (
          <CircleHelp size={14} strokeWidth={2} />
        )}
      </span>
      <span className="waiting-section-label">{label}</span>
      <span className="waiting-section-count">{count} 件</span>
    </div>
  );
}

export function ProjectChip({
  snapshot,
  projectId,
  link = false,
}: { snapshot: ConsoleSnapshot; projectId: string | null; link?: boolean }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  if (!project) return null;
  const inner = (
    <>
      <ProjectMark project={project} />
      <span className="chip-project-name">{projectDisplayName(project)}</span>
    </>
  );
  if (link) {
    return (
      <a className="chip-project chip-project-link" href={`#/projects/${project.id}`}>
        {inner}
      </a>
    );
  }
  return <span className="chip-project">{inner}</span>;
}

/** 判断待ちの項目。題とプロジェクト、人間にしてほしいことを出し、notes の全文は「全文を見る」でその場に開く */
function WaitingTaskItem({
  snapshot,
  task,
  now,
}: { snapshot: ConsoleSnapshot; task: ConsoleTaskItem; now: Date }) {
  const ask = taskHumanAction(task.data) ?? taskSummary(task.data);
  const why = taskWhyHuman(task.data);
  const where = taskHumanWhereLabel(task.data, ask ?? task.title);
  return (
    <CtxTarget
      label="タスクのメニュー"
      excerpt={task.title}
      items={taskMenuItems(snapshot, task, true)}
    >
      <article className="panel-item waiting-task-card" data-waiting-task={task.id}>
        <span className="activity-icon amber" aria-hidden="true">
          <UserRound size={18} />
        </span>
        <div className="panel-item-main">
          <a className="panel-item-title" href={routeHash({ kind: "task", taskId: task.id })}>
            {task.title}
          </a>
          <div className="panel-chips">
            <ProjectChip snapshot={snapshot} projectId={task.project_id} />
            {where ? (
              <span className="panel-where-chip" data-human-where={task.id}>
                {where}
              </span>
            ) : null}
            <span className="activity-time">{relativeText(task.updated_at, now)}</span>
          </div>
          {ask ? (
            <div className="panel-ask">
              <span className="panel-ask-label">あなたにしてほしいこと</span>
              <span className="panel-ask-text">{ask}</span>
            </div>
          ) : null}
          {why ? (
            <div className="panel-why">
              <span className="panel-why-label">なぜあなたか</span>
              <span className="panel-why-text">{why}</span>
            </div>
          ) : null}
          <a className="qt-task-open" href={routeHash({ kind: "task", taskId: task.id })}>
            作業を確認する
          </a>
          {task.notes ? <FoldedNotes taskId={task.id} notes={task.notes} /> : null}
        </div>
      </article>
    </CtxTarget>
  );
}

export function WaitingSections({
  snapshot,
  now,
  vm,
  onAnswerQuestion,
  onSubmitInstruction,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  vm: ConsoleViewModel;
  onAnswerQuestion?: AppProps["onAnswerQuestion"];
  onSubmitInstruction?: AppProps["onSubmitInstruction"];
}) {
  return (
    <>
      {vm.asking.length > 0 && <WaitingSectionHead label="返事" count={vm.asking.length} />}
      {vm.asking.map((lease) => (
        <WorkerQuestion
          key={lease.id}
          lease={lease}
          snapshot={snapshot}
          onSubmit={onSubmitInstruction}
        />
      ))}
      {vm.questions.length > 0 && <WaitingSectionHead label="判断" count={vm.questions.length} />}
      {vm.questions.map((item) => (
        <Question key={item.id} item={item} onAnswer={onAnswerQuestion} />
      ))}
      {vm.waitingTasks.length > 0 && (
        <WaitingSectionHead label="作業" count={vm.waitingTasks.length} />
      )}
      {vm.waitingTasks.map((task) => (
        <WaitingTaskItem key={task.id} snapshot={snapshot} task={task} now={now} />
      ))}
      {vm.decidedQuestions.length > 0 && (
        <details className="qt-recent-questions">
          <summary>回答済みの質問 · {vm.decidedQuestions.length}</summary>
          {[...vm.decidedQuestions].reverse().map((item) => (
            <Question key={item.id} item={item} onAnswer={onAnswerQuestion} />
          ))}
        </details>
      )}
    </>
  );
}
