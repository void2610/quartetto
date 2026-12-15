// Console の人間の発言の待ち受け (CN-12)。ConsoleInbox への長命の WebSocket 1 本を保ち、
// 知らせが届いた時点で未読を取り、控えに入れて送り出しを予約する。
// 55 秒ごとの長い待ち受けを張り直すと、そのたびに Durable Object が起こされるため張り直さない。
import { type ConsoleAttachmentMeta, consoleMessageHead } from "@quartetto/core/pure/console";
import type { Caps } from "./caps.js";
import { checkTaskWorkers } from "./console-check.js";
import { noticeStaleHumans } from "./console-stale.js";
import { stopTaskWorkers } from "./console-stop.js";
import { hubGet, hubPost } from "./hub-client.js";
import { resetIdleStopBounce } from "./idle-stop.js";
import { noteConversation } from "./organizer.js";
import { runtimeFile, state } from "./state.js";
import { consoleUtterance, recordUtteranceAsync } from "./utterances.js";
import { armFlush, confirmWake, enqueue, persistWakeQueue } from "./wake-queue.js";

export interface ConsoleWaitMessage {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
  /** CN-26: 添付のメタ (実体は Hub から取って手元に保存する) */
  attachments?: ConsoleAttachmentMeta[];
}

/** 起こす文の「人間」の節の1行。会話に入ったかは起こす文の連番の目印で確かめる */
export function humanEventText(msg: ConsoleWaitMessage, attachmentPaths: string[] = []): string {
  const parts = [consoleMessageHead(msg.action, msg.ref), msg.text ?? ""].filter(
    (p) => p.length > 0,
  );
  const base = `(${msg.id}) ${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n  添付画像:\n${attachmentPaths.map((p) => `  - ${p}`).join("\n")}`;
}

/** CN-26: 添付の保存先 */
export const ATTACHMENTS_DIR = "attachments";

const ATTACHMENT_EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/avif": "avif",
};

/**
 * CN-26: 添付の実体を Hub から取り、手元に保存して絶対パスを返す。
 * $.fs.write はテキスト専用なので、base64 の復号と書き込みは python3 に任せる
 */
export async function saveConsoleAttachment(
  caps: Caps,
  hubUrl: string,
  att: ConsoleAttachmentMeta,
): Promise<string> {
  const data = (await hubGet(caps.fetch, hubUrl, `/v1/console/attachments/${att.id}`)) as {
    data_base64?: string;
    mime?: string;
  } | null;
  if (!data?.data_base64) throw new Error("添付の実体が取れませんでした");
  const homeResult = await caps.processRun(["printenv", "HOME"]);
  const home = homeResult.exitCode === 0 ? homeResult.stdout.trim() : "";
  if (!home) throw new Error("HOME が分かりません");
  const dir = runtimeFile(home, ATTACHMENTS_DIR);
  await caps.processRun(["mkdir", "-p", dir]);
  const ext = ATTACHMENT_EXT[data.mime ?? att.mime] ?? "bin";
  const path = `${dir}/${att.id}.${ext}`;
  const written = await caps.processRun(
    [
      "python3",
      "-c",
      "import sys, base64; open(sys.argv[1], 'wb').write(base64.b64decode(sys.stdin.read()))",
      path,
    ],
    { stdin: data.data_base64 },
  );
  if (written.exitCode !== 0) throw new Error("添付を保存できませんでした");
  return path;
}

/** pick は Hub で1回だけ効くので、待ち受け・見回り・ツールの後のどれが先に見つけても控えに1回だけ入る */
export async function pickConsoleMessages(
  caps: Caps,
  hubUrl: string,
  messages: readonly ConsoleWaitMessage[],
  now: number = Date.now(),
): Promise<string[]> {
  const picked: string[] = [];
  for (const msg of messages) {
    const ok = await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${msg.id}/pick`, {}).catch(
      () => null,
    );
    if (!ok) continue;
    // Console の発言も端末の発言と同じ記録と分類にかける。pick は1回だけ効くので分類も1件1回
    const utterance = consoleUtterance(msg);
    if (utterance) {
      noteConversation({ humanAt: now });
      recordUtteranceAsync(
        caps.fetch,
        caps.modelComplete,
        caps.utteranceModel?.() ?? "haiku",
        hubUrl,
        utterance,
      );
    }
    // 現状確認は mod が返事を済ませるので、Conductor を起こさず、返事のガードにも載せない (お知らせの1行だけ)
    if (msg.action === "check" && msg.ref) {
      const checked = await checkTaskWorkers(caps, hubUrl, { id: msg.id, ref: msg.ref }).catch(
        () => null,
      );
      await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${msg.id}/delivered`, {}).catch(
        () => undefined,
      );
      enqueue(
        {
          kind: "mod",
          ref: msg.id,
          action: "check",
          category: "info",
          text:
            checked?.infoLine ??
            `人間が ${msg.ref} の「現状確認」を押しましたが、mod は返事を出せませんでした`,
        },
        now,
      );
      picked.push(msg.id);
      continue;
    }
    // CN-13: この発言で起きたターンの返事には in_reply_to を付ける
    state.pendingConsoleReplyTo = msg.id;
    const attachmentPaths: string[] = [];
    for (const att of msg.attachments ?? []) {
      const saved = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
      if (saved) attachmentPaths.push(saved);
    }
    // Console の「止める」は、Conductor のターンを待たずに mod がその場で Worker を止め、
    // 結果を Console に返す。Conductor には人間が止めたことと結果を起こしで知らせる
    const stopped =
      msg.action === "stop" && msg.ref
        ? await stopTaskWorkers(caps, hubUrl, { id: msg.id, ref: msg.ref }).catch(() => null)
        : null;
    enqueue(
      {
        kind: "human",
        // 同じ ref への同じ action (go の連打など) は1件にまとめる。ref の無い発言は1件ずつ
        ref: msg.ref && msg.action !== "note" ? msg.ref : msg.id,
        action: msg.action,
        category: "human",
        text: stopped
          ? `${humanEventText(msg, attachmentPaths)}\n  人間が「止める」を押しました。${stopped.wakeNote}`
          : humanEventText(msg, attachmentPaths),
        messageId: msg.id,
      },
      now,
    );
    picked.push(msg.id);
  }
  if (picked.length > 0) {
    // 人間の新しい発言が来たら、止まりの差し戻しを再び出せるようにする (idle-stop.ts)
    resetIdleStopBounce();
    await persistWakeQueue(caps);
  }
  return picked;
}

/**
 * 未読の伝言を1回取り、控えに入れて数秒後の送り出しを予約する。
 * 接続の直後 (切れていた間の取りこぼし防止) と、知らせが届いたときに呼ぶ。
 */
export async function fetchPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
): Promise<{ received: number; picked: number }> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  })) as { items?: ConsoleWaitMessage[] };
  const items = out.items ?? [];
  const picked = await pickConsoleMessages(caps, hubUrl, items);
  await confirmWake(caps, hubUrl).catch(() => undefined);
  await noticeStaleHumans(caps, hubUrl).catch(() => undefined);
  armFlush(caps, hubUrl);
  return { received: items.length, picked: picked.length };
}

/** 未読の取り込み1回分。待ち受けの知らせを受けたときと同じ口を使う */
export const consoleWaitOnce = fetchPendingConsoleMessages;

import { type ConsoleWaitLoopOptions, consoleSocketUrl, listen } from "./notification-socket.js";
export * from "./notification-socket.js";

export async function consoleWaitLoop(
  caps: Caps,
  hubUrl: string,
  options: ConsoleWaitLoopOptions = {},
) {
  return listen(caps, hubUrl, {
    ...options,
    url: consoleSocketUrl(hubUrl),
    receive: () => fetchPendingConsoleMessages(caps, hubUrl),
    tick: async () => {
      await confirmWake(caps, hubUrl).catch(() => undefined);
      await noticeStaleHumans(caps, hubUrl).catch(() => undefined);
      armFlush(caps, hubUrl);
    },
  });
}

/** session.start から待ち受けを始める。二重には始めない */
export function startConsoleWaitLoop(caps: Caps, hubUrl: string): void {
  if (state.consoleWaitStarted) return;
  state.consoleWaitStarted = true;
  void consoleWaitLoop(caps, hubUrl).catch(() => undefined);
}
