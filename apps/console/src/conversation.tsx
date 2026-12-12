import {
  CONVERSATION_PAGE_SIZE,
  type ConsoleConversationItem,
  type ConsoleSnapshot,
  joinConversation,
  mergeConversationById,
} from "@quartetto/core/pure/console";
import { Bot, Inbox } from "lucide-react";
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { ScrollArea } from "./components/ui/scroll-area.js";
import { Composer } from "./conversation-composer.js";
import { MessageBubble, ReplyBubble, WaitingCard } from "./conversation-messages.js";
import {
  type ConsoleViewModel,
  type LocalConversationItem,
  type LocalSendState,
  conversationTailKey,
  isNearBottom,
  isOwnSendingItem,
  nextNewMessageCount,
} from "./view.js";

export { MessageBubble } from "./conversation-messages.js";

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
