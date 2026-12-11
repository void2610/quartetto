// 控えの画面 (Agenda.dc.html)。判断のカード以外の控えを、開いているものと
// 直近7日に済んだものに分けて出す。操作のボタンは置かない
import type {
  ConsoleAgendaListItem,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgendaListStatus,
} from "@quartetto/core/pure/console";
import { routeHash } from "@quartetto/core/pure/console";
import { ClipboardList, Clock, Hourglass, MessageCircle, SquareCheckBig } from "lucide-react";
import * as React from "react";
import { LinkedText } from "./linked-text.js";
import { formatJst, relativeText } from "./view.js";

export interface AgendaViewProps {
  /** 開いている控え (判断のカード以外) の件数。タブと左の一覧で同じ数を使う */
  openCount?: number;
  now: Date;
  onLoad: (query: ConsoleAgendaListQuery) => Promise<ConsoleAgendaListPage>;
}

interface AgendaState {
  items: ConsoleAgendaListItem[];
  next: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

const INITIAL_STATE: AgendaState = {
  items: [],
  next: null,
  loading: true,
  loadingMore: false,
  error: null,
};

const KIND_LABELS: Record<string, string> = {
  followup: "確かめること",
  rule_candidate: "あなたの発言",
  waiting_on: "待っていること",
};

type AgendaGroup = "overdue" | "upcoming" | "none";

const GROUP_LABELS: Record<AgendaGroup, string> = {
  overdue: "期限が過ぎた",
  upcoming: "期限つき",
  none: "期限なし",
};

function groupOf(item: ConsoleAgendaListItem, now: Date): AgendaGroup {
  if (!item.due_at) return "none";
  return Date.parse(item.due_at) < now.getTime() ? "overdue" : "upcoming";
}

/** 行の丸のアイコンと色。期限のある行は時計 (過ぎたものは赤)、無い行は種類で決める */
function agendaIcon(
  item: ConsoleAgendaListItem,
  status: ConsoleAgendaListStatus,
  now: Date,
): { tone: string; icon: React.ReactNode } {
  if (status === "open" && item.due_at) {
    const overdue = Date.parse(item.due_at) < now.getTime();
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
  if (diff < 0) {
    const days = Math.max(1, Math.floor(-diff / (24 * 60 * 60_000)));
    return {
      tone: "chip-red",
      text: `期限 ${at}・${days}日過ぎ`,
      phoneText: `${days}日過ぎ`,
    };
  }
  if (diff < 24 * 60 * 60_000) {
    const hours = Math.max(1, Math.floor(diff / (60 * 60_000)));
    return {
      tone: "chip-amber",
      text: `期限 ${at}・あと${hours}時間`,
      phoneText: `${at}・あと${hours}時間`,
    };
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
      label: "会話のこの発言へ",
    };
  }
  return null;
}

function bodyText(item: ConsoleAgendaListItem): string {
  // rule_candidate はもとの発言の原文をかぎ括弧で出す。引けなければ控えの本文のまま
  if (item.kind === "rule_candidate" && item.ref_text) return `「${item.ref_text}」`;
  return item.content;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 控えの画面 (左の一覧の「控え」)。開いたときとタブを押したときだけ読む */
export function AgendaView({ openCount, now, onLoad }: AgendaViewProps) {
  const [status, setStatus] = React.useState<ConsoleAgendaListStatus>("open");
  const [state, setState] = React.useState<AgendaState>(INITIAL_STATE);
  const [openIds, setOpenIds] = React.useState<ReadonlySet<string>>(new Set());
  const requestRef = React.useRef(0);

  React.useEffect(() => {
    const req = ++requestRef.current;
    setState(INITIAL_STATE);
    setOpenIds(new Set());
    onLoad({ status }).then(
      (page) => {
        if (req !== requestRef.current) return;
        setState({
          items: page.items,
          next: page.next_cursor,
          loading: false,
          loadingMore: false,
          error: null,
        });
      },
      (err: unknown) => {
        if (req !== requestRef.current) return;
        setState({ ...INITIAL_STATE, loading: false, error: errorText(err) });
      },
    );
  }, [status, onLoad]);

  const loadMore = () => {
    if (!state.next || state.loadingMore) return;
    const req = requestRef.current;
    setState((s) => ({ ...s, loadingMore: true, error: null }));
    onLoad({ status, cursor: state.next }).then(
      (page) => {
        if (req !== requestRef.current) return;
        setState((s) => ({
          ...s,
          items: [...s.items, ...page.items],
          next: page.next_cursor,
          loadingMore: false,
        }));
      },
      (err: unknown) => {
        if (req !== requestRef.current) return;
        setState((s) => ({ ...s, loadingMore: false, error: errorText(err) }));
      },
    );
  };

  const toggle = (id: string) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // 開いているものは3つの区切りに分け、行の無い区切りは見出しごと出さない。
  // 済んだものは区切らずに並べる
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
        <h1 className="task-title agenda-heading">控え</h1>
        <div className="agenda-tools">
          <div className="art-seg" role="tablist" aria-label="控えの状態">
            <button
              type="button"
              role="tab"
              aria-selected={status === "open"}
              className={`art-seg-item${status === "open" ? " is-on" : ""}`}
              data-agenda-tab="open"
              onClick={() => setStatus("open")}
            >
              開いている{openCount !== undefined && openCount > 0 ? ` ${openCount}` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={status === "done"}
              className={`art-seg-item${status === "done" ? " is-on" : ""}`}
              data-agenda-tab="done"
              onClick={() => setStatus("done")}
            >
              済んだ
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
                ? "開いている控えはありません"
                : "直近 7 日に済んだ控えはありません"}
            </span>
          </div>
        ) : (
          <div className="agenda-list">
            {groups.map(({ group, items }) => (
              <section
                key={group ?? "done"}
                className="agenda-group"
                aria-label={group ? GROUP_LABELS[group] : "済んだ控え"}
              >
                {group ? <h2 className="agenda-group-label">{GROUP_LABELS[group]}</h2> : null}
                {items.map((item) => (
                  <AgendaRow
                    key={item.id}
                    item={item}
                    status={status}
                    now={now}
                    open={openIds.has(item.id)}
                    onToggle={() => toggle(item.id)}
                  />
                ))}
              </section>
            ))}
            {state.next ? (
              <button
                type="button"
                className="art-more-btn"
                data-agenda-more
                disabled={state.loadingMore}
                onClick={loadMore}
              >
                {state.loadingMore ? "読み込み中…" : "もっと見る"}
              </button>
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
  // 右端の時刻。開いているものは書いた時刻、済んだものは閉じた時刻 (相対)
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
