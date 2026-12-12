import {
  type ConsoleConversationItem,
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  routeHash,
  taskHumanAction,
  taskSummary,
  truncateLines,
} from "@quartetto/core/pure/console";
import { Bot, ChevronDown, ChevronRight, ChevronUp, CircleHelp, UserRound } from "lucide-react";
import * as React from "react";
import { MessageActions, messageMenuItems, taskMenuItems } from "./action-menus.js";
import { AgentAvatar } from "./agent-logo.js";
import { LeaseCardArtifacts } from "./artifacts.js";
import { AttachmentImages, AttachmentThumb } from "./attachments.js";
import { CtxTarget } from "./context-menu.js";
import { type DeliveryIconKind, DeliveryStateIcon } from "./delivery-state.js";
import { leaseChip } from "./lease-activity.js";
import { Markdown } from "./markdown.js";
import {
  type ConsoleViewModel,
  type LocalConversationItem,
  decisionTitle,
  formatHm,
  messageDeliveryLabel,
  projectDisplayName,
} from "./view.js";

export function MessageBubble({
  item,
  now = new Date(),
}: {
  item: LocalConversationItem;
  now?: Date;
}) {
  const delivery = messageDeliveryLabel(item, now);
  const from = item.source === "chat" ? " · アプリから" : "";
  const attachments = item.attachments ?? [];
  const localUrls = item.local_attachment_urls ?? [];
  const stateIcon: { kind: DeliveryIconKind; label: string } =
    item.send_state === "sending"
      ? { kind: "sending", label: "送信中" }
      : item.send_state === "failed"
        ? {
            kind: "failed",
            label: item.send_error
              ? `送信に失敗しました：${item.send_error}`
              : "送信に失敗しました",
          }
        : { kind: delivery.kind, label: delivery.text };
  return (
    <CtxTarget
      label="発言のメニュー"
      excerpt={item.text ?? undefined}
      items={messageMenuItems(item)}
    >
      <div className="bubble-row is-message" data-conversation-id={item.id}>
        <div className="bubble bubble-message">
          {localUrls.length > 0 ? (
            <div className="bubble-attachments">
              {localUrls.map((url) => (
                <img key={url} src={url} alt="添付画像" />
              ))}
            </div>
          ) : attachments.length > 0 ? (
            <div className="bubble-attachments">
              {attachments.map((a) => (
                <AttachmentThumb key={a.id} id={a.id} />
              ))}
            </div>
          ) : null}
          {item.text ? <p>{item.text}</p> : null}
        </div>
        <p className="message-meta">
          {formatHm(item.created_at)} ·{" "}
          <DeliveryStateIcon kind={stateIcon.kind} label={stateIcon.label} />
          {from}
        </p>
        <MessageActions item={item} />
      </div>
    </CtxTarget>
  );
}

/** lease の開始を Conductor の返事の下に出すカード。lease があるときだけ描く。下にタスクの成果物を3件まで出す */
function LeaseCard({
  lease,
  snapshot,
  now,
}: { lease: ConsoleLeaseItem; snapshot: ConsoleSnapshot; now: Date }) {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  if (!task) return null;
  const executor = (snapshot.executors ?? []).find((e) => e.id === lease.executor_id);
  const executorName = executor?.name ?? lease.executor_id;
  const project = (snapshot.projects ?? []).find((p) => p.id === task.project_id);
  const chip = leaseChip(lease);
  return (
    <div className="lease-card-wrap">
      <CtxTarget
        label="タスクのメニュー"
        excerpt={task.title}
        items={taskMenuItems(snapshot, task, false)}
      >
        <a
          className="lease-card"
          href={routeHash({ kind: "task", taskId: task.id })}
          aria-label={`${task.title} のスレッドを開く`}
        >
          <AgentAvatar
            kind={executor?.kind ?? ""}
            name={executorName}
            className="lease-avatar"
            size={18}
          />
          <div className="lease-main">
            <div className="lease-title">{task.title}</div>
            <div className="lease-sub">
              <span>
                {executorName}
                {project ? ` · ${projectDisplayName(project)}` : ""}
              </span>
              <span className={`chip chip-in-sub ${chip.tone}`}>
                {chip.icon}
                {chip.label}
              </span>
            </div>
          </div>
          <span className={`chip chip-outer ${chip.tone}`}>
            {chip.icon}
            {chip.label}
          </span>
          <span className="open-thread" aria-hidden="true">
            <ChevronRight size={16} />
          </span>
        </a>
      </CtxTarget>
      <LeaseCardArtifacts
        artifacts={lease.artifacts ?? []}
        total={lease.artifact_total ?? 0}
        taskId={task.id}
        repo={project?.repo ?? null}
        now={now}
      />
    </div>
  );
}

export function ReplyBubble({
  item,
  leases,
  snapshot,
  now,
}: {
  item: ConsoleConversationItem;
  leases: ConsoleLeaseItem[];
  snapshot: ConsoleSnapshot;
  now: Date;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const full = item.text ?? "";
  const { text: head, truncated } = truncateLines(full, 20);
  return (
    <CtxTarget label="発言のメニュー" excerpt={full} items={messageMenuItems(item)}>
      <div className="reply-row" data-conversation-id={item.id}>
        <div className="reply-avatar" aria-hidden="true">
          <Bot size={18} />
        </div>
        <div className="reply-main">
          <div className="reply-name-row">
            <span className="reply-name">Conductor</span>
            <span className="reply-time">{formatHm(item.created_at)}</span>
          </div>
          <div className="bubble bubble-reply">
            <Markdown>{expanded ? full : head}</Markdown>
            {truncated ? (
              <button
                type="button"
                className="show-full-btn"
                data-show-full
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
            ) : null}
            <AttachmentImages attachments={item.attachments} />
            {leases.map((lease) => (
              <LeaseCard key={lease.id} lease={lease} snapshot={snapshot} now={now} />
            ))}
          </div>
          <MessageActions item={item} />
        </div>
      </div>
    </CtxTarget>
  );
}

/** スマホで会話の上に出るあなた待ちのカード (Waiting.dc.html の手本) */
export function WaitingCard({
  vm,
  onOpenWaiting,
}: {
  vm: ConsoleViewModel;
  onOpenWaiting?: () => void;
}) {
  if (vm.counts.waiting === 0) return null;
  // 要約の1行は先頭の問いと、作業の human_action の並び (判断があるときも作業を落とさない)
  const firstQuestion = vm.questions[0] ? decisionTitle(vm.questions[0].content) : null;
  const names = [
    ...(firstQuestion ? [firstQuestion] : []),
    ...vm.waitingTasks.map((t) => taskHumanAction(t.data) ?? taskSummary(t.data) ?? t.title),
  ].join("、");
  return (
    <button type="button" className="waiting-card" data-waiting-open onClick={onOpenWaiting}>
      <span className="activity-icon amber" style={{ flexBasis: 32, height: 32 }}>
        {vm.waitingTasks.length > 0 ? (
          <UserRound size={16} strokeWidth={2} />
        ) : (
          <CircleHelp size={16} strokeWidth={2} />
        )}
      </span>
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={{ fontSize: 14, fontWeight: 600, lineHeight: "20px" }}>
          あなた待ちが {vm.counts.waiting} 件
        </span>
        <span style={{ display: "flex", gap: 6 }}>
          {vm.questions.length > 0 ? (
            <span className="waiting-chip">判断 {vm.questions.length} 件</span>
          ) : null}
          {vm.waitingTasks.length > 0 ? (
            <span className="waiting-chip">作業 {vm.waitingTasks.length} 件</span>
          ) : null}
        </span>
        <span
          style={{
            fontSize: 12,
            lineHeight: "16px",
            color: "var(--muted)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {names}
        </span>
      </span>
      <ChevronRight size={18} style={{ color: "var(--muted)" }} />
    </button>
  );
}
