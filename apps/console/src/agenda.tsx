// 確認事項の画面 (Agenda.dc.html)。判断のカード以外の確認事項を、未完了の項目と
// 直近7日に完了した項目に分けて出す。
import type {
  ConsoleAgendaChange,
  ConsoleAgendaListItem,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgendaListStatus,
} from "@quartetto/core/pure/console";
import { routeHash } from "@quartetto/core/pure/console";
import { ClipboardList, Clock, Hourglass, MessageCircle, SquareCheckBig } from "lucide-react";
import * as React from "react";
import { AgendaActions } from "./agenda-actions.js";
import { MoreButton, useCursorList } from "./cursor-list.js";
import { LinkedText } from "./linked-text.js";
import { formatJst, relativeText } from "./view.js";

export interface AgendaViewProps {
  /** 未完了の確認事項 (判断のカード以外) の件数。タブと左の一覧で同じ数を使う */
  openCount?: number;
  now: Date;
  onChange?: (command: ConsoleAgendaChange) => Promise<void>;
  onLoad: (query: ConsoleAgendaListQuery) => Promise<ConsoleAgendaListPage>;
}

const KIND_LABELS: Record<string, string> = {
  followup: "フォローアップ",
  rule_candidate: "ルール候補",
  waiting_on: "結果待ち",
};

type AgendaGroup = "overdue" | "upcoming" | "none";

const GROUP_LABELS: Record<AgendaGroup, string> = {
  overdue: "期限超過",
  upcoming: "期限あり",
  none: "期限なし",
};

function groupOf(item: ConsoleAgendaListItem, now: Date): AgendaGroup {
  if (!item.due_at) return "none";
  return Date.parse(item.due_at) <= now.getTime() ? "overdue" : "upcoming";
}

/** 行の丸のアイコンと色。期限のある行は時計 (過ぎたものは赤)、無い行は種類で決める */
function agendaIcon(
  item: ConsoleAgendaListItem,
  status: ConsoleAgendaListStatus,
  now: Date,
): { tone: string; icon: React.ReactNode } {
  if (status === "open" && item.due_at) {
    const overdue = Date.parse(item.due_at) <= now.getTime();
    return { tone: overdue ? "is-red" : "", icon: <Clock size={16} /> };
  }
  if (item.kind === "rule_candidate") return { tone: "is-blue", icon: <MessageCircle size={16} /> };
  if (item.kind === "waiting_on") return { tone: "", icon: <Hourglass size={16} /> };
  return { tone: "", icon: <SquareCheckBig size={16} /> };
}

interface DueChip {
  tone: string;
  /** デスクトップのチップ (期限 M/D H:MM・…) */
  text: string;
  /** スマホの2行目の頭の小さいチップ */
  phoneText: string;
}

/** 期限のチップ。時刻は日本時間。残り24時間を切ったら琥珀で「あとN時間」 */
function dueChip(item: ConsoleAgendaListItem, now: Date): DueChip | null {
  if (!item.due_at) return null;
  const due = Date.parse(item.due_at);
  if (!Number.isFinite(due)) return null;
  const at = formatJst(item.due_at);
  const diff = due - now.getTime();
  if (diff <= 0) {
    const elapsed = -diff;
    const amount =
      elapsed >= 86400000
        ? `${Math.floor(elapsed / 86400000)}日`
        : elapsed >= 3600000
          ? `${Math.floor(elapsed / 3600000)}時間`
          : `${Math.floor(elapsed / 60000)}分`;
    const label = elapsed < 60000 ? "期限到来" : `${amount}超過`;
    return { tone: "chip-red", text: `期限 ${at}・${label}`, phoneText: label };
  }
  if (diff < 86400000) {
    const left =
      diff < 3600000 ? `あと${Math.ceil(diff / 60000)}分` : `あと${Math.floor(diff / 3600000)}時間`;
    return { tone: "chip-amber", text: `期限 ${at}・${left}`, phoneText: `${at}・${left}` };
  }
  const days = Math.floor(diff / (24 * 60 * 60_000));
  return {
    tone: "chip-gray",
    text: `期限 ${at}・あと${days}日`,
    phoneText: `${at}・あと${days}日`,
  };
}

/** 関わるものへのリンク。タスクは題、Console の発言は会話のその発言へ。引けなければ出さない */
function refLink(item: ConsoleAgendaListItem): { href: string; label: string } | null {
  if (item.ref?.startsWith("tsk_") && item.ref_title) {
    return { href: routeHash({ kind: "task", taskId: item.ref }), label: item.ref_title };
  }
  if (item.ref_message_id) {
    return {
      href: routeHash({ kind: "conductor", messageId: item.ref_message_id }),
      label: "元の発言を表示",
    };
  }
  return null;
}

function bodyText(item: ConsoleAgendaListItem): string {
  // rule_candidate はもとの発言の原文をかぎ括弧で出す。引けなければ確認事項の本文のまま
  if (item.kind === "rule_candidate" && item.ref_text) return `「${item.ref_text}」`;
  return item.content;
}

/** 確認事項の画面 (左の一覧の「確認事項」)。開いたときとタブを押したときだけ読む */
export function AgendaView({ openCount, now, onLoad, onChange }: AgendaViewProps) {
  const [query, setQuery] = React.useState<{ status: ConsoleAgendaListStatus }>({ status: "open" });
  const { status } = query;
  const setStatus = (status: ConsoleAgendaListStatus) => setQuery({ status });
  const reload = () => setQuery((prev) => ({ ...prev }));
  const [openIds, setOpenIds] = React.useState<ReadonlySet<string>>(new Set());
  const load = React.useCallback(
    (cursor?: string) => {
      if (cursor !== undefined) return onLoad({ ...query, cursor });
      setOpenIds(new Set());
      return onLoad(query);
    },
    [query, onLoad],
  );
  const { state, loadMore } = useCursorList(load);

  const toggle = (id: string) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // 未完了の項目は3つの区切りに分け、行の無い区切りは見出しごと出さない。
  // 完了した項目は区切らずに並べる
  const groups: { group: AgendaGroup | null; items: ConsoleAgendaListItem[] }[] =
    status === "done"
      ? [{ group: null, items: state.items }]
      : (["overdue", "upcoming", "none"] as const)
          .map((group) => ({
            group,
            items: state.items.filter((item) => groupOf(item, now) === group),
          }))
          .filter((g) => g.items.length > 0);

  return (
    <div className="page-wrap agenda-page" data-agenda-view>
      <div className="page-inner agenda-inner">
        <h1 className="task-title agenda-heading">確認事項</h1>
        <div className="agenda-tools">
          <div className="art-seg" role="tablist" aria-label="確認事項の状態">
            <button
              type="button"
              role="tab"
              aria-selected={status === "open"}
              className={`art-seg-item${status === "open" ? " is-on" : ""}`}
              data-agenda-tab="open"
              onClick={() => setStatus("open")}
            >
              未完了{openCount !== undefined && openCount > 0 ? ` ${openCount}` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={status === "done"}
              className={`art-seg-item${status === "done" ? " is-on" : ""}`}
              data-agenda-tab="done"
              onClick={() => setStatus("done")}
            >
              完了
            </button>
          </div>
        </div>
        {state.loading ? (
          <div className="agenda-list" aria-busy="true" aria-label="読み込み中">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="art-sk" aria-hidden="true">
                <div className="sk" style={{ width: 36, height: 36, borderRadius: 999 }} />
                <div className="art-sk-lines">
                  <div className="sk" style={{ width: "62%", height: 14 }} />
                  <div className="sk" style={{ width: "38%", height: 12 }} />
                </div>
              </div>
            ))}
          </div>
        ) : state.items.length === 0 && !state.error ? (
          <div className="empty-state">
            <ClipboardList size={24} />
            <span>
              {status === "open"
                ? "未完了の確認事項はありません"
                : "過去 7 日間に完了した確認事項はありません"}
            </span>
          </div>
        ) : (
          <div className="agenda-list">
            {groups.map(({ group, items }) => (
              <section
                key={group ?? "done"}
                className="agenda-group"
                aria-label={group ? GROUP_LABELS[group] : "完了した確認事項"}
              >
                {group ? <h2 className="agenda-group-label">{GROUP_LABELS[group]}</h2> : null}
                {items.map((item) => (
                  <div className="agenda-entry" key={item.id}>
                    <AgendaRow
                      item={item}
                      status={status}
                      now={now}
                      open={openIds.has(item.id)}
                      onToggle={() => toggle(item.id)}
                    />
                    {onChange && (
                      <AgendaActions
                        item={item}
                        status={status}
                        change={onChange}
                        reload={reload}
                      />
                    )}
                  </div>
                ))}
              </section>
            ))}
            {state.next ? (
              <MoreButton data-agenda-more loading={state.loadingMore} onClick={loadMore} />
            ) : null}
          </div>
        )}
        {state.error ? (
          <output className="task-note-sent is-failed agenda-error">
            読み込めませんでした（{state.error}）
          </output>
        ) : null}
      </div>
    </div>
  );
}

function AgendaRow({
  item,
  status,
  now,
  open,
  onToggle,
}: {
  item: ConsoleAgendaListItem;
  status: ConsoleAgendaListStatus;
  now: Date;
  open: boolean;
  onToggle: () => void;
}) {
  const { tone, icon } = agendaIcon(item, status, now);
  const chip = status === "open" ? dueChip(item, now) : null;
  const link = refLink(item);
  const kindLabel = KIND_LABELS[item.kind] ?? item.kind;
  // 右端の時刻。未完了の項目は書いた時刻、完了した項目は閉じた時刻 (相対)
  const time = relativeText(
    status === "done" ? (item.resolved_at ?? item.created_at) : item.created_at,
    now,
  );
  const linkEl = link ? (
    <a href={link.href} onClick={(e) => e.stopPropagation()}>
      {link.label}
    </a>
  ) : null;
  return (
    <div
      className={`agenda-row${open ? " is-open" : ""}`}
      data-agenda-item={item.id}
      // biome-ignore lint/a11y/useSemanticElements: 中に関わるものへのリンクがあるので button にはできない。行を押すと全文を開閉する
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
    >
      <span className={`agenda-icon ${tone}`} aria-hidden="true">
        {icon}
      </span>
      <span className="agenda-main">
        <span className="agenda-body">
          <LinkedText text={bodyText(item)} />
        </span>
        <span className="agenda-meta agenda-meta-desktop">
          {kindLabel}
          {linkEl ? (
            <>
              {" · "}
              {linkEl}
            </>
          ) : null}
        </span>
        <span className="agenda-meta agenda-meta-phone">
          {chip ? (
            <span className={`chip agenda-chip-phone ${chip.tone}`}>{chip.phoneText}</span>
          ) : null}
          <span>
            {kindLabel} · {time}
          </span>
        </span>
        {open && linkEl ? (
          <span className="agenda-meta agenda-meta-phone-link">{linkEl}</span>
        ) : null}
      </span>
      {chip ? <span className={`chip agenda-chip ${chip.tone}`}>{chip.text}</span> : null}
      <span className="agenda-time">{time}</span>
    </div>
  );
}
