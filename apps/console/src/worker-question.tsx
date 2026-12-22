import {
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  leaseOwner,
  leaseThreadLink,
  routeHash,
} from "@quartetto/core/pure/console";
import { instructionTiming } from "@quartetto/core/pure/worker-instruction";
import { ArrowUpRight, CircleHelp, ShieldQuestion } from "lucide-react";
import type { AppProps } from "./app-props.js";
import { ReplyButton } from "./task-instructions.js";
import { projectDisplayName } from "./view.js";

/** 返事や承認を待って止まっている Worker の問いかけ */
export function WorkerQuestion({
  lease,
  snapshot,
  onSubmit,
}: {
  lease: ConsoleLeaseItem;
  snapshot: ConsoleSnapshot;
  onSubmit?: AppProps["onSubmitInstruction"];
}) {
  if (!lease.asking) return null;
  const { agent, name = lease.agent_id ?? "Worker" } = leaseOwner(snapshot, lease);
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  const project = snapshot.projects.find((p) => p.id === lease.project_id);
  const host = snapshot.hosts?.find((h) => h.id === lease.host_id);
  const approval = lease.asking.kind === "approval";
  const thread = leaseThreadLink(snapshot, lease);
  const timing =
    !approval && agent && lease.instruction_closed === false
      ? instructionTiming(agent.kind, host?.start, lease.external_ref)
      : null;
  const Icon = approval ? ShieldQuestion : CircleHelp;
  const meta = [project ? projectDisplayName(project) : null, name, host?.name].filter(Boolean);
  return (
    <article className="qt-question" data-asking={lease.asking.kind}>
      <header>
        <span>
          <Icon size={15} />
          {approval ? "承認待ち" : "入力待ち"}
        </span>
        {lease.task_id && (
          <a href={routeHash({ kind: "task", taskId: lease.task_id })}>
            タスクを開く
            <ArrowUpRight size={14} />
          </a>
        )}
      </header>
      <h3>{task?.title ?? "タスク"}</h3>
      <small className="qt-asking-meta">{meta.join(" · ")}</small>
      <p className="qt-asking-text">{lease.asking.text.replace(/^承認待ち：/u, "")}</p>
      {(thread || (timing && onSubmit)) && (
        <div className="qt-choices">
          {timing && onSubmit && agent && lease.task_id && (
            <ReplyButton
              leaseId={lease.id}
              taskId={lease.task_id}
              name={name}
              kind={agent.kind}
              timing={timing}
              submit={onSubmit}
            />
          )}
          {thread && (
            <a className="qt-asking-open" href={thread.url} target="_blank" rel="noreferrer">
              {approval ? `${thread.label.replace(/で開く$/u, "で承認する")}` : thread.label}
              <ArrowUpRight size={14} />
            </a>
          )}
        </div>
      )}
    </article>
  );
}
