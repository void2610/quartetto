import {
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  leaseOwner,
} from "@quartetto/core/pure/console";
import {
  INSTRUCTION_HISTORY_LIMIT,
  type WorkerInstruction,
  instructionTiming,
} from "@quartetto/core/pure/worker-instruction";
import { Inbox, MessageSquarePlus } from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import type { AppProps } from "./app-props.js";
import { type CtxMenuItem, NavMoreButton } from "./context-menu.js";
import { LeaseActivity, leaseChip } from "./lease-activity.js";
import { TaskWorkerButtons } from "./task-actions.js";
import { InstructionComposer, InstructionHistory } from "./task-instructions.js";
import { canInterruptLease, relativeText } from "./view.js";

interface OwnerProps {
  detail: ConsoleTaskDetail;
  snapshot: ConsoleSnapshot;
  leases: ConsoleLeaseItem[];
  now: Date;
  onSubmitInstruction?: AppProps["onSubmitInstruction"];
}

export function TaskOwners({ detail, snapshot, leases, now, onSubmitInstruction }: OwnerProps) {
  const { task, instructions } = detail;
  const [target, setTarget] = React.useState<string | null>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const close = React.useCallback((leaseId: string, restoreFocus: boolean) => {
    setTarget((id) => (id === leaseId ? null : id));
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);
  const [local, setLocal] = React.useState<WorkerInstruction[]>([]);
  const known = React.useMemo(
    () => new Set(instructions?.map((i) => i.request_id)),
    [instructions],
  );
  React.useEffect(() => {
    // 履歴が次の 50 件に入れ替わっても、照合済みの表示を再び先頭に戻さない。
    if (local.some((i) => known.has(i.request_id)))
      setLocal((items) => items.filter((i) => !known.has(i.request_id)));
  }, [known, local]);
  const accepted = (item: WorkerInstruction) => {
    setLocal((items) =>
      [item, ...items.filter((i) => i.request_id !== item.request_id)].slice(
        0,
        INSTRUCTION_HISTORY_LIMIT,
      ),
    );
  };
  const history = [...local.filter((i) => !known.has(i.request_id)), ...(instructions ?? [])];
  const assigned = new Map(detail.leases.map((l) => [l.id, leaseOwner(snapshot, l)]));
  const names = new Map(detail.leases.map((l) => [l.id, assigned.get(l.id)?.name]));
  const owners = leases.flatMap((lease, index) => {
    const agent = assigned.get(lease.id)?.agent;
    if (!agent) return [];
    const host = snapshot.hosts?.find((h) => h.id === lease.host_id);
    const label = names.get(lease.id) ?? agent.name;
    const sameName = leases.filter(
      (other) => other.id !== lease.id && assigned.get(other.id)?.name === label,
    );
    const distinctHost =
      host?.name &&
      !sameName.some(
        (other) => snapshot.hosts?.find((h) => h.id === other.host_id)?.name === host.name,
      );
    const name = sameName.length ? `${label}（${distinctHost ? host.name : index + 1}）` : label;
    names.set(lease.id, name);
    const sshHost = host?.config?.ssh_host;
    const chip = leaseChip(lease);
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
    return [{ lease, agent, name, sshHost, chip, active, timing }];
  });
  const items: CtxMenuItem[] = owners.flatMap(({ lease, name, timing }) => {
    if (!timing || !onSubmitInstruction) return [];
    return [
      {
        label: owners.length === 1 ? "直接指示を送る" : `${name} に直接指示`,
        icon: <MessageSquarePlus size={16} />,
        onSelect: () => setTarget(lease.id),
      },
    ];
  });
  return (
    <>
      <section className="section-card surface tight" aria-label="担当">
        <div className="owner-heading">
          <h2 className="section-title">担当</h2>
          {items.length ? (
            <NavMoreButton buttonRef={trigger} label="担当の操作" items={items} />
          ) : null}
        </div>
        {owners.length ? (
          owners.map(({ lease, agent, name, sshHost, chip, active, timing }) => (
            <div key={lease.id} className="task-owner">
              <div className="owner-summary">
                <div className="owner-row">
                  <AgentAvatar kind={agent.kind} name={name} className="owner-avatar" size={20} />
                  <div style={{ flex: 1, minWidth: 0 }}>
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
                <LeaseActivity lease={lease} now={now} />
                {active && leases.length === 1 ? (
                  <TaskWorkerButtons
                    taskId={task.id}
                    canStop={canInterruptLease(lease, snapshot.agents)}
                    conversation={snapshot.conversation}
                  />
                ) : null}
              </div>
              {timing && onSubmitInstruction && instructions ? (
                <InstructionComposer
                  leaseId={lease.id}
                  taskId={task.id}
                  name={name}
                  open={target === lease.id}
                  onClose={close}
                  timing={timing}
                  instructions={instructions}
                  submit={onSubmitInstruction}
                  onAccepted={accepted}
                />
              ) : null}
            </div>
          ))
        ) : (
          <div className="empty-state">
            <Inbox size={24} />
            <span>担当はまだいません</span>
          </div>
        )}
      </section>
      {history.length ? (
        <InstructionHistory items={history.slice(0, INSTRUCTION_HISTORY_LIMIT)} names={names} />
      ) : null}
    </>
  );
}
