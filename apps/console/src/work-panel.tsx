import {
  type ConsoleLeaseItem,
  type ConsolePrItem,
  type ConsoleSnapshot,
  conductorUsageLimitUntil,
  describeRecentEvent,
  filterConsoleEvents,
  routeHash,
} from "@quartetto/core/pure/console";
import { PR_REVIEW_LABELS, type PrReviewStatus } from "@quartetto/core/pure/pr-review";
import {
  Activity,
  ArrowRight,
  Bot,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  Copy,
  GitPullRequest,
  Inbox,
  MessageCircleWarning,
  UserRound,
  X,
} from "lucide-react";
import * as React from "react";
import { taskMenuItems } from "./action-menus.js";
import { type CtxMenuItem, CtxTarget, NavMoreButton, copyWithToast } from "./context-menu.js";
import { type DecisionSession, DecisionStack } from "./decisions.js";
import type { PanelTab } from "./swipe.js";
import { recentEventIconNode } from "./timeline.js";
import {
  buildViewModel,
  formatHm,
  panelReviewRows,
  panelRunningLeases,
  prNumber,
  prUrl,
  recentEventCount,
  relativeText,
} from "./view.js";
import { ProjectChip, WaitingSectionHead, WaitingTaskItem } from "./waiting.js";

/** 作業パネルの「稼働中」の1件 (WorkPanel.dc.html) */
function PanelLeaseItem({
  lease,
  snapshot,
  now,
  tinted,
}: { lease: ConsoleLeaseItem; snapshot: ConsoleSnapshot; now: Date; tinted: boolean }) {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  const executor = (snapshot.executors ?? []).find((e) => e.id === lease.executor_id);
  const last = lease.last_activity_at ?? lease.latest_worker_status_at ?? lease.acquired_at;
  const card = (
    <article className={`panel-item${tinted ? " tinted" : ""}`} data-panel-lease={lease.id}>
      <span className="activity-icon blue" aria-hidden="true">
        <Activity size={18} />
      </span>
      <div className="panel-item-main">
        <div className="panel-item-head">
          {task ? (
            <a className="panel-item-title" href={routeHash({ kind: "task", taskId: task.id })}>
              {task.title}
            </a>
          ) : (
            <span className="panel-item-title">{lease.task_id ?? lease.id}</span>
          )}
          {task ? (
            <NavMoreButton label="タスクのメニュー" items={taskMenuItems(snapshot, task, false)} />
          ) : null}
        </div>
        <div className="panel-chips">
          <ProjectChip snapshot={snapshot} projectId={lease.project_id} />
          <span className="chip-project panel-chip-muted">
            {executor?.name ?? lease.executor_id}
          </span>
        </div>
        {lease.activity_text ? <p className="panel-item-now">{lease.activity_text}</p> : null}
        <div className="panel-item-last">最後の動き {relativeText(last, now)}</div>
      </div>
    </article>
  );
  // 「…」と右クリックは同じメニュー。画面の最前面に出るので会話の欄の後ろに隠れない
  return task ? (
    <CtxTarget
      label="タスクのメニュー"
      excerpt={task.title}
      items={taskMenuItems(snapshot, task, false)}
    >
      {card}
    </CtxTarget>
  ) : (
    card
  );
}

function PanelRecentList({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const [limit, setLimit] = React.useState(8);
  const events = filterConsoleEvents(snapshot.events);
  if (events.length === 0) {
    return (
      <div className="empty-state">
        <Inbox size={24} />
        <span>最近の出来事はありません</span>
      </div>
    );
  }
  return (
    <>
      {/* 人間が1行の形より読みやすいと言った、前の出来事の項目の形 (アイコンの丸・題・プロジェクトと時刻・説明) */}
      {events.slice(0, limit).map((ev, i) => {
        const view = describeRecentEvent(ev, snapshot);
        const href = view.taskId ? routeHash({ kind: "task", taskId: view.taskId }) : view.href;
        return (
          <article
            className={`activity-item panel-event-item${i % 2 === 1 ? " tinted" : ""}`}
            key={ev.seq}
          >
            <span className={`activity-icon ${view.tone}`}>{recentEventIconNode(view.icon)}</span>
            <div className="activity-main">
              <div className="activity-title" style={{ fontWeight: 500 }}>
                {href ? <a href={href}>{view.title}</a> : view.title}
              </div>
              <div className="activity-meta">
                <ProjectChip snapshot={snapshot} projectId={view.projectId} link />
                <span className="activity-time">{relativeText(ev.created_at, now)}</span>
              </div>
              {view.desc ? <p className="activity-desc">{view.desc}</p> : null}
            </div>
          </article>
        );
      })}
      {events.length > limit && limit < 20 ? (
        <button type="button" className="panel-more-btn" onClick={() => setLimit(20)}>
          もっと見る
          <ChevronDown size={14} strokeWidth={2} />
        </button>
      ) : null}
    </>
  );
}

const PR_REVIEW_ICONS: Record<PrReviewStatus, React.ReactNode> = {
  ok: <CircleCheck size={16} strokeWidth={2} />,
  running: <Clock size={16} strokeWidth={2} />,
  changes: <MessageCircleWarning size={16} strokeWidth={2} />,
  fail: <CircleX size={16} strokeWidth={2} />,
  draft: <CircleDashed size={16} strokeWidth={2} />,
  none: <CircleMinus size={16} strokeWidth={2} />,
};

/** レビュー待ちの行のメニューの項目 */
function prMenuItems(pr: ConsolePrItem, url: string | null): CtxMenuItem[] {
  const items: CtxMenuItem[] = [];
  if (url) {
    items.push({
      label: "PR を開く",
      icon: <GitPullRequest size={18} />,
      onSelect: () => {
        window.open(url, "_blank", "noopener");
      },
    });
  }
  if (pr.task_id) {
    const href = routeHash({ kind: "task", taskId: pr.task_id });
    items.push({
      label: "タスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = href;
      },
    });
  }
  if (url) {
    items.push({
      label: "URL をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(url),
    });
  }
  return items;
}

/** パネルの下の欄 (レビュー待ち)。どのタブでも出す */
function PanelBottom({ snapshot }: { snapshot: ConsoleSnapshot }) {
  const reviews = panelReviewRows(snapshot);
  if (reviews.length === 0) return null;
  return (
    <div className="panel-bottom">
      {reviews.length > 0 ? (
        <section className="panel-section" aria-label="レビュー待ち" data-panel-review>
          <div className="panel-section-head">
            <span className="panel-section-title">レビュー待ち</span>
            <span className="panel-section-count">{reviews.length}</span>
          </div>
          {reviews.map(({ pr, status }) => {
            const url = pr.url ?? prUrl(pr.ref);
            const num = prNumber(pr.ref);
            const label = PR_REVIEW_LABELS[status];
            const items = prMenuItems(pr, url);
            const inner = (
              <>
                <span
                  className={`panel-row-icon pr-${status}`}
                  role="img"
                  aria-label={label}
                  title={label}
                >
                  {PR_REVIEW_ICONS[status]}
                </span>
                {num ? <span className="panel-row-num">#{num}</span> : null}
                <span className="panel-row-title">{pr.title ?? pr.task_title ?? pr.ref}</span>
              </>
            );
            return (
              <CtxTarget
                key={pr.id}
                label="PR のメニュー"
                excerpt={pr.title ?? pr.ref}
                items={items}
              >
                <div className="panel-row" data-review-row={status}>
                  {url ? (
                    <a
                      className="panel-row-link"
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`PR #${num ?? pr.ref} を GitHub で開く`}
                    >
                      {inner}
                    </a>
                  ) : (
                    <span className="panel-row-link">{inner}</span>
                  )}
                  <NavMoreButton label="PR のメニュー" items={items} above />
                </div>
              </CtxTarget>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

export function RightPanelContent({
  snapshot,
  now,
  decisionSession,
  inSheet,
  tab,
  onTabChange,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  decisionSession?: DecisionSession;
  /** FIX-61 (4): シートの中では閉じるボタンをシート側の1つだけにする */
  inSheet?: boolean;
  /** タブの状態は AppView が持ち、スワイプでのタブ移動と共有する */
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
}) {
  const vm = buildViewModel(snapshot, now);
  const setTab = onTabChange;
  const conductor = vm.conductor;
  const running = panelRunningLeases(snapshot);
  const cards: {
    key: PanelTab;
    icon: React.ReactNode;
    num: number;
    label: string;
    panel: string;
  }[] = [
    {
      key: "waiting",
      icon: <UserRound size={16} strokeWidth={2} />,
      num: vm.questions.length + vm.waitingTasks.length,
      label: "あなた待ち",
      panel: "あなた待ちの一覧",
    },
    {
      key: "running",
      icon: <Activity size={16} strokeWidth={2} />,
      num: running.length,
      label: "稼働中",
      panel: "稼働中の一覧",
    },
    {
      key: "recent",
      icon: <Clock size={16} strokeWidth={2} />,
      num: recentEventCount(snapshot.events, now),
      label: "最近",
      panel: "最近の出来事",
    },
  ];
  const status = conductor ? (
    conductorUsageLimitUntil(conductor, now) ? (
      <div className="panel-status is-stale conductor-usage-limit">
        <span className="status-dot" style={{ background: "var(--amber)" }} />
        {`上限で止まっている（${formatHm(conductorUsageLimitUntil(conductor, now) as string)} まで）`}
      </div>
    ) : vm.conductorStale ? (
      <div className="panel-status is-stale conductor-stale">
        <span className="status-dot" style={{ background: "var(--red)" }} />
        止まっている
      </div>
    ) : conductor.state === "working" ? (
      <div className="panel-status">
        <span className="status-dot" style={{ background: "var(--green)" }} />
        作業中
        {conductor.turn_started_at ? ` · ${formatHm(conductor.turn_started_at)} から` : ""}
      </div>
    ) : (
      <div className="panel-status">
        <span className="status-dot" style={{ background: "var(--faint)" }} />
        待機中
        {conductor.turn_completed_at
          ? ` · 最後の返事 ${formatHm(conductor.turn_completed_at)}`
          : ""}
      </div>
    )
  ) : (
    <div className="panel-status">
      <span className="status-dot" style={{ background: "var(--faint)" }} />
      様子はまだありません
    </div>
  );
  const current = cards.find((c) => c.key === tab) as (typeof cards)[number];
  return (
    <>
      <div className="panel-identity">
        <div className="panel-avatar" aria-hidden="true">
          <Bot size={20} />
        </div>
        <div className="panel-who">
          <div className="panel-name">Conductor</div>
          {status}
        </div>
        {inSheet ? null : (
          <button
            type="button"
            className="icon-button panel-close"
            data-panel-close
            aria-label="作業パネルを閉じる"
          >
            <X size={18} />
          </button>
        )}
      </div>
      <div className="panel-cards">
        {cards.map((c) => (
          <button
            key={c.key}
            type="button"
            aria-pressed={tab === c.key}
            className={`panel-card is-${c.key}${tab === c.key ? " is-active" : ""}${c.num > 0 ? " has-items" : ""}`}
            data-panel-tab={c.key}
            onClick={() => setTab(c.key)}
          >
            <span className="panel-card-icon" aria-hidden="true">
              {c.icon}
            </span>
            <span className="panel-card-num">{c.num}</span>
            <span className="panel-card-label">{c.label}</span>
          </button>
        ))}
      </div>
      {/* カードと同じタブを指すピルの帯 (Muse の UI のセグメント)。選んだピルは帯の中を滑る */}
      <div className="panel-tabs" role="tablist" aria-label="作業パネルの表示">
        <span
          className="panel-tab-pill"
          aria-hidden="true"
          data-index={cards.findIndex((c) => c.key === tab)}
        />
        {cards.map((c) => (
          <button
            key={c.key}
            type="button"
            role="tab"
            aria-selected={tab === c.key}
            className={`panel-tab${tab === c.key ? " is-active" : ""}`}
            data-panel-pill={c.key}
            onClick={() => setTab(c.key)}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div
        className="activity-list panel-tab-panel"
        role="tabpanel"
        aria-label={current.panel}
        key={tab}
      >
        {tab === "waiting" ? (
          <>
            {vm.questions.length === 0 && vm.waitingTasks.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>あなた待ちはありません</span>
              </div>
            ) : null}
            {vm.questions.length > 0 ? (
              <WaitingSectionHead label="判断" count={vm.questions.length} />
            ) : null}
            {/* CN-29: 判断は1件ずつカードで出す */}
            <DecisionStack snapshot={snapshot} now={now} session={decisionSession} />
            {vm.waitingTasks.length > 0 ? (
              <WaitingSectionHead label="作業" count={vm.waitingTasks.length} />
            ) : null}
            {vm.waitingTasks.map((task) => (
              <WaitingTaskItem key={task.id} snapshot={snapshot} task={task} now={now} />
            ))}
          </>
        ) : tab === "running" ? (
          <>
            {running.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>稼働中はありません</span>
              </div>
            ) : null}
            {running.map((lease, i) => (
              <PanelLeaseItem
                key={lease.id}
                lease={lease}
                snapshot={snapshot}
                now={now}
                tinted={i % 2 === 1}
              />
            ))}
          </>
        ) : (
          <PanelRecentList snapshot={snapshot} now={now} />
        )}
      </div>
      <PanelBottom snapshot={snapshot} />
    </>
  );
}
