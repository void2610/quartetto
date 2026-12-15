import {
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  leaseOwner,
} from "@quartetto/core/pure/console";
import { instructionTiming } from "@quartetto/core/pure/worker-instruction";
import { Inbox } from "lucide-react";
import { Fragment } from "react";
import { AgentAvatar } from "./agent-logo.js";
import { LeaseActivity, leaseChip } from "./lease-activity.js";
import { TaskWorkerButtons } from "./task-actions.js";
import { canInterruptLease, relativeText } from "./view.js";

export function taskOwners(
  detail: ConsoleTaskDetail,
  snapshot: ConsoleSnapshot,
  leases: ConsoleLeaseItem[],
) {
  const { task, instructions } = detail;
  const rows = leases.flatMap((lease) => {
    const { agent, name } = leaseOwner(snapshot, lease);
    if (!agent || !name) return [];
    const host = snapshot.hosts?.find((h) => h.id === lease.host_id);
    const active = lease.status === "active" && lease.task_id === task.id;
    const timing =
      active &&
      lease.instruction_closed === false &&
      instructions &&
      lease.project_id === task.project_id &&
      task.status !== "done" &&
      task.status !== "cancelled" &&
      !task.data?.organizer &&
      !lease.external_ref?.organizer
        ? instructionTiming(agent.kind, host?.start, lease.external_ref)
        : null;
    const inTimeline =
      !!lease.activity_text &&
      detail.events.some(
        (e) =>
          e.lease_id === lease.id &&
          e.type === "worker.activity" &&
          e.payload.text === lease.activity_text,
      );
    return [{ lease, agent, name, host, active, timing, inTimeline }];
  });
  return rows.map((row, index) => {
    const same = rows.filter((other) => other !== row && other.name === row.name);
    if (!same.length) return row;
    const host = row.host?.name;
    const suffix = host && !same.some((other) => other.host?.name === host) ? host : index + 1;
    return { ...row, name: `${row.name}（${suffix}）` };
  });
}

export function TaskOwners({
  owners,
  snapshot,
  taskId,
  now,
}: {
  owners: ReturnType<typeof taskOwners>;
  snapshot: ConsoleSnapshot;
  taskId: string;
  now: Date;
}) {
  return (
    <section className="section-card surface tight task-owners" aria-label="担当">
      <h2 className="section-title">担当</h2>
      {owners.length ? (
        owners.map(({ lease, agent, name, host, inTimeline }) => {
          const chip = leaseChip(lease);
          const sshHost = host?.config?.ssh_host;
          return (
            <Fragment key={lease.id}>
              <div className="owner-row">
                <AgentAvatar kind={agent.kind} name={name} className="owner-avatar" size={20} />
                <div className="owner-identity">
                  <div className="owner-name">{name}</div>
                  <div className="owner-sub">
                    {typeof sshHost === "string" && sshHost ? `${sshHost} から操作 · ` : ""}
                    {relativeText(lease.acquired_at, now)}に開始
                    {lease.status === "active"
                      ? ""
                      : ` · ${relativeText(lease.updated_at, now)}に閉じた`}
                  </div>
                </div>
                <span className={`chip ${chip.tone}`}>
                  {chip.icon}
                  {chip.label}
                </span>
              </div>
              {inTimeline ? null : <LeaseActivity lease={lease} now={now} />}
            </Fragment>
          );
        })
      ) : (
        <div className="empty-state">
          <Inbox size={24} />
          <span>担当はまだいません</span>
        </div>
      )}
      {owners.length === 1 && owners[0]?.active ? (
        <TaskWorkerButtons
          taskId={taskId}
          canStop={canInterruptLease(owners[0].lease, snapshot.agents)}
          conversation={snapshot.conversation}
        />
      ) : null}
    </section>
  );
}
