import {
  CONVERSATION_PAGE_SIZE,
  type ConsoleConversationItem,
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  joinConversation,
  mergeConversationById,
  routeHash,
  taskHumanAction,
  taskSummary,
  truncateLines,
} from "@quartetto/core/pure/console";
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  ImagePlus,
  Inbox,
  UserRound,
  X,
} from "lucide-react";
import * as React from "react";
import { MessageActions, messageMenuItems, taskMenuItems } from "./action-menus.js";
import { AgentAvatar } from "./agent-logo.js";
import type { AppProps } from "./app-props.js";
import { LeaseCardArtifacts } from "./artifacts.js";
import { AttachmentImages, AttachmentThumb } from "./attachments.js";
import { ScrollArea } from "./components/ui/scroll-area.js";
import { CtxTarget } from "./context-menu.js";
import { type DeliveryIconKind, DeliveryStateIcon } from "./delivery-state.js";
import { leaseChip } from "./lease-activity.js";
import { Markdown } from "./markdown.js";
import {
  type ConsoleViewModel,
  type LocalConversationItem,
  type LocalSendState,
  conversationTailKey,
  formatHm,
  isNearBottom,
  isOwnSendingItem,
  messageDeliveryLabel,
  nextNewMessageCount,
  parseDecisionContent,
  projectDisplayName,
} from "./view.js";

/** 開いたときと発言が増えたときに最新の発言までスクロールする */
/** 会話の一番上からこの距離まで来たら古いページを読み足す */
const OLDER_TRIGGER_PX = 80;

/** 会話の中の発言の要素。id は利用者の URL から来るので、セレクタに埋めずに比べる */
function conversationElement(viewport: HTMLElement, id: string): HTMLElement | undefined {
  return Array.from(viewport.querySelectorAll<HTMLElement>("[data-conversation-id]")).find(
    (e) => e.dataset.conversationId === id,
  );
}

function offsetInViewport(viewport: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
}

export function scrollToLatest(container: { scrollTop: number; scrollHeight: number }): void {
  container.scrollTop = container.scrollHeight;
}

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

function ReplyBubble({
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

/** 入力欄 (手本の形)。空のとき送信ボタンは押せない。最大8行まで伸びる */
function Composer({ attachments = [] }: { attachments?: { url: string }[] }) {
  const [text, setText] = React.useState("");
  const areaRef = React.useRef<HTMLTextAreaElement>(null);
  // CN-27: 「引用して返信」は入力欄に「> 」で始まる引用を入れてフォーカスする
  React.useEffect(() => {
    const onQuote = (e: Event) => {
      const quoted = (e as CustomEvent<string>).detail
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setText((prev) => (prev ? `${quoted}\n\n${prev}` : `${quoted}\n`));
      requestAnimationFrame(() => areaRef.current?.focus());
    };
    window.addEventListener("qt-quote", onQuote);
    return () => window.removeEventListener("qt-quote", onQuote);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 高さの調整は入力のたびに行う
  React.useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 8 * 24 + 12)}px`;
  }, [text]);
  return (
    <div className="composer">
      {attachments.length > 0 ? (
        <div className="composer-attachments">
          {attachments.map((a, i) => (
            <span className="composer-thumb" key={a.url}>
              <img src={a.url} alt="添付画像" />
              <button
                type="button"
                className="thumb-remove"
                data-remove-attachment={i}
                aria-label="添付を外す"
              >
                <X size={14} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="composer-row">
        <label className="attach-button" aria-label="画像を添付">
          <ImagePlus size={20} />
          <input type="file" accept="image/*" multiple hidden data-attach-input />
        </label>
        <textarea
          ref={areaRef}
          data-note-text
          rows={1}
          placeholder="Conductor にメッセージ"
          aria-label="Conductor へのメッセージ"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="button"
          className="send-button"
          data-send-note
          aria-label="送信"
          disabled={text.trim().length === 0 && attachments.length === 0}
        >
          <ArrowUp size={18} />
        </button>
      </div>
    </div>
  );
}

/** スマホで会話の上に出るあなた待ちのカード (Waiting.dc.html の手本) */
function WaitingCard({
  vm,
  onOpenWaiting,
}: {
  vm: ConsoleViewModel;
  onOpenWaiting?: () => void;
}) {
  if (vm.counts.waiting === 0) return null;
  // 要約の1行は先頭の問いと、作業の human_action の並び (判断があるときも作業を落とさない)
  const firstQuestion = vm.questions[0]
    ? parseDecisionContent(vm.questions[0].content).question
    : null;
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

export function Conversation({
  vm,
  snapshot,
  now,
  local,
  composerKey,
  pendingAttachments,
  onOpenWaiting,
  onLoadOlder,
  messageId,
}: {
  vm: ConsoleViewModel;
  snapshot: ConsoleSnapshot;
  now: Date;
  local?: LocalSendState;
  composerKey?: number;
  pendingAttachments?: { url: string }[];
  onOpenWaiting?: () => void;
  onLoadOlder?: AppProps["onLoadOlderConversation"];
  /** 発言のリンク (#/conductor?message=…) で開いた発言 */
  messageId?: string;
}) {
  const latest = [...vm.conversation, ...(local?.items ?? [])].slice(-50);
  // 遡って読み足した発言。最新の50件の窓から押し出された発言もここに残し、つなぎ目を空けない
  const [kept, setKept] = React.useState<ConsoleConversationItem[]>([]);
  const [olderDone, setOlderDone] = React.useState(false);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [olderError, setOlderError] = React.useState<string | null>(null);
  const items: LocalConversationItem[] = kept.length > 0 ? joinConversation(kept, latest) : latest;
  const canLoadOlder =
    onLoadOlder !== undefined && !olderDone && vm.conversation.length >= CONVERSATION_PAGE_SIZE;
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const innerRef = React.useRef<HTMLDivElement>(null);
  // 上にいるときに届いた Conductor のメッセージの数 (札に出す。ChatNewMessages.dc.html)
  const [newMessageCount, setNewMessageCount] = React.useState(0);
  const latestKey = conversationTailKey(vm.conversation);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 最新の会話が変わったときだけ読み足した側へ写す
  React.useEffect(() => {
    if (kept.length === 0) return;
    setKept((prev) => mergeConversationById(prev, vm.conversation));
  }, [latestKey]);
  const loadingOlderRef = React.useRef(false);
  const anchorRef = React.useRef<{ id: string; offset: number } | null>(null);
  const olderStateRef = React.useRef({ items, canLoadOlder, conversation: vm.conversation });
  olderStateRef.current = { items, canLoadOlder, conversation: vm.conversation };
  const loadOlder = React.useCallback(async () => {
    const { items: shown, canLoadOlder: can, conversation } = olderStateRef.current;
    const head = shown[0];
    const viewport = viewportRef.current;
    if (!onLoadOlder || !can || !head || !viewport || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await onLoadOlder({ created_at: head.created_at, id: head.id });
      const el = conversationElement(viewport, head.id);
      if (el) anchorRef.current = { id: head.id, offset: offsetInViewport(viewport, el) };
      setKept((prev) =>
        mergeConversationById(mergeConversationById(prev, conversation), page.items),
      );
      if (!page.has_more) setOlderDone(true);
    } catch (e) {
      setOlderError(e instanceof Error ? e.message : String(e));
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [onLoadOlder]);
  // 上に足した分だけ下げ、見ていた発言の位置を動かさない
  const headId = items[0]?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 先頭の発言が変わったときだけ位置を直す
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const anchor = anchorRef.current;
    if (!viewport || !anchor) return;
    anchorRef.current = null;
    const el = conversationElement(viewport, anchor.id);
    if (el) viewport.scrollTop += offsetInViewport(viewport, el) - anchor.offset;
  }, [headId]);
  // FIX-52: 件数ではなく最後の項目の変化で追従する。一番下を見ているときだけ動かし、自分が送ったときは必ず動かす
  const tailKey = conversationTailKey(items);
  const lastItem = items[items.length - 1];
  const stickRef = React.useRef(true);
  const prevTailRef = React.useRef<{ tailKey: string; lastId: string | null } | null>(null);
  const loadOlderRef = React.useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onScroll = () => {
      stickRef.current = isNearBottom(viewport);
      // 自分で一番下まで送ったら札を消し、件数を戻す
      if (stickRef.current) {
        setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
      }
      if (viewport.scrollTop <= OLDER_TRIGGER_PX) void loadOlderRef.current();
    };
    viewport.addEventListener("scroll", onScroll);
    return () => viewport.removeEventListener("scroll", onScroll);
  }, []);
  // 中身の高さが変わったとき (画像の読み込み、返事が伸びる、待ちの行など)、
  // 下の方にいる人は一番下へ送り続けて置いていかない
  React.useEffect(() => {
    const viewport = viewportRef.current;
    const inner = innerRef.current;
    if (!viewport || !inner || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickRef.current) scrollToLatest(viewport);
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 追従は最後の項目のキーが変わったときだけ行う
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const prev = prevTailRef.current;
    const first = prev === null;
    const changed = prev?.tailKey !== tailKey;
    prevTailRef.current = { tailKey, lastId: lastItem?.id ?? null };
    if (!first && !changed) return;
    const ownSending = isOwnSendingItem(lastItem);
    if (!first) {
      setNewMessageCount((count) =>
        nextNewMessageCount(count, {
          kind: "tail",
          isNewItem: prev.lastId !== (lastItem?.id ?? null),
          isConductor: lastItem?.kind === "reply",
          nearBottom: stickRef.current,
          ownSending,
        }),
      );
    }
    if (first || stickRef.current || ownSending) {
      scrollToLatest(viewport);
      stickRef.current = true;
    }
  }, [tailKey]);
  const goToLatest = React.useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    stickRef.current = true;
    setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, []);
  // 発言のリンク: 読み込み済みに無ければ見つかるまで遡り、見つかったらその発言を出す
  const shownMessageRef = React.useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 読み足すたびに探し直す
  React.useEffect(() => {
    if (!messageId || shownMessageRef.current === messageId) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const el = conversationElement(viewport, messageId);
    if (el) {
      shownMessageRef.current = messageId;
      el.scrollIntoView?.({ block: "center" });
      stickRef.current = isNearBottom(viewport);
      if (stickRef.current) {
        setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
      }
      return;
    }
    if (canLoadOlder && !loadingOlder && !olderError) void loadOlder();
    else if (!canLoadOlder) shownMessageRef.current = messageId;
  }, [messageId, headId, canLoadOlder, loadingOlder, olderError]);
  const conductor = snapshot.conductor ?? null;
  const thinking = conductor?.state === "working" && !vm.conductorStale;
  return (
    <section className="chat">
      {/* FIX-61 (8): カードの後ろに地の色を敷き、会話が潜り込まないようにする */}
      <div className="waiting-card-zone">
        <WaitingCard vm={vm} onOpenWaiting={onOpenWaiting} />
      </div>
      <div className="chat-list-wrap">
        <ScrollArea className="chat-list" data-chat-list viewportRef={viewportRef}>
          <div className="chat-inner" ref={innerRef}>
            {loadingOlder ? (
              <p className="chat-older-status" aria-busy="true" data-older-loading>
                読み込み中…
              </p>
            ) : null}
            {olderError ? <p className="send-error">{olderError}</p> : null}
            {items.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>会話はまだありません</span>
              </div>
            ) : null}
            {items.map((item, i) => {
              if (item.kind !== "reply")
                return <MessageBubble key={item.id} item={item} now={now} />;
              const prev = items[i - 1];
              const leases = snapshot.leases.filter(
                (l) =>
                  Date.parse(l.acquired_at) <= Date.parse(item.created_at) &&
                  (!prev || Date.parse(l.acquired_at) > Date.parse(prev.created_at)),
              );
              return (
                <ReplyBubble
                  key={item.id}
                  item={item}
                  leases={leases}
                  snapshot={snapshot}
                  now={now}
                />
              );
            })}
            {thinking ? (
              <div className="thinking-row">
                <div className="reply-avatar" aria-hidden="true">
                  <Bot size={18} />
                </div>
                <output className="thinking" aria-label="Conductor が作業中">
                  <span />
                  <span />
                  <span />
                </output>
              </div>
            ) : null}
            {local?.error ? <p className="send-error">送信に失敗しました：{local.error}</p> : null}
          </div>
        </ScrollArea>
        {newMessageCount > 0 ? (
          <button
            type="button"
            className="new-messages-pill"
            aria-label={`新しいメッセージ ${newMessageCount} 件へ移動`}
            onClick={goToLatest}
          >
            ↓ 新しいメッセージ {newMessageCount} 件
          </button>
        ) : null}
      </div>
      <div className="composer-wrap">
        <Composer key={composerKey ?? 0} attachments={pendingAttachments ?? []} />
      </div>
    </section>
  );
}
