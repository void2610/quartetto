import {
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  explanationsFor,
  pendingAskRefs,
  routeHash,
  taskHumanAction,
  taskHumanWhereLabel,
  taskSummary,
  taskWhyHuman,
} from "@quartetto/core/pure/console";
import { ChevronDown, ChevronUp, CircleHelp, LoaderCircle, UserRound } from "lucide-react";
import * as React from "react";
import { taskMenuItems } from "./action-menus.js";
import { CtxTarget, NavMoreButton } from "./context-menu.js";
import { type DecisionSession, DecisionStack } from "./decisions.js";
import { Markdown } from "./markdown.js";
import { ProjectMark } from "./project-mark.js";
import { WaitingTaskActions } from "./task-actions.js";
import type { ConsoleViewModel } from "./view.js";
import { projectDisplayName, relativeText } from "./view.js";

/** あなた待ちの節の見出し (判断・作業)。件数は入口・タブの数と同じ選び方で数えたもの */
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

/** 判断待ちの項目 (WorkPanel.dc.html, CN-21)。題とプロジェクト、人間にしてほしいことを出し、notes の全文は「全文を見る」でその場に開く */
function WaitingTaskItem({
  snapshot,
  task,
  now,
}: { snapshot: ConsoleSnapshot; task: ConsoleTaskItem; now: Date }) {
  const [expanded, setExpanded] = React.useState(false);
  const ask = taskHumanAction(task.data) ?? taskSummary(task.data);
  const why = taskWhyHuman(task.data);
  const where = taskHumanWhereLabel(task.data, ask ?? task.title);
  const explanations = explanationsFor(snapshot.conversation ?? [], task.id);
  const asking = pendingAskRefs(snapshot.conversation ?? []).has(task.id);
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
          {asking ? (
            <span className="ask-pending-chip" data-ask-pending={task.id}>
              <LoaderCircle size={12} className="spin" />
              詳しく聞いています
            </span>
          ) : null}
          {explanations.map((ex) => (
            <div className="ask-explanation" data-ask-explanation={task.id} key={ex.id}>
              <div className="ask-explanation-label">Conductor からの説明</div>
              <Markdown>{ex.text ?? ""}</Markdown>
            </div>
          ))}
          {task.notes ? (
            <>
              {expanded ? (
                // CN-28: 全文は高さ (grid-template-rows 0fr→1fr) で開く
                <div className="notes-fold">
                  <div className="notes-fold-inner">
                    <Markdown>{task.notes}</Markdown>
                  </div>
                </div>
              ) : null}
              <button
                type="button"
                className="show-full-btn"
                data-show-notes={task.id}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? (
                  <>
                    閉じる
                    <ChevronUp size={14} />
                  </>
                ) : (
                  <>
                    全文を見る
                    <ChevronDown size={14} />
                  </>
                )}
              </button>
            </>
          ) : null}
          <WaitingTaskActions
            key={task.id}
            task={task}
            menu={
              <NavMoreButton label="タスクのメニュー" items={taskMenuItems(snapshot, task, true)} />
            }
          />
        </div>
      </article>
    </CtxTarget>
  );
}

export function WaitingSections({
  snapshot,
  now,
  vm,
  session,
  variant,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  vm: ConsoleViewModel;
  session: DecisionSession;
  variant: "panel" | "sheet";
}) {
  return (
    <>
      {vm.questions.length > 0 ? (
        <WaitingSectionHead label="判断" count={vm.questions.length} />
      ) : null}
      {/* CN-29: 判断は1件ずつカードで出す */}
      <DecisionStack snapshot={snapshot} vm={vm} variant={variant} session={session} />
      {vm.waitingTasks.length > 0 ? (
        <WaitingSectionHead label="作業" count={vm.waitingTasks.length} />
      ) : null}
      {vm.waitingTasks.map((task) => (
        <WaitingTaskItem key={task.id} snapshot={snapshot} task={task} now={now} />
      ))}
    </>
  );
}
