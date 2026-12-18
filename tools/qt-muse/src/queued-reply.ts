// 実行中の Muse に送った文は手順の区切りまで会話に出ない (2026-12-11 実測) ので、控えて後の status で確かめる
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RawWindow } from "./driver.js";
import { threadIdFromUrl } from "./panel.js";
import { freshHumanReply } from "./reply-landed.js";

const QUEUED_DIR =
  process.env.QT_MUSE_QUEUED_DIR ?? join(homedir(), ".local", "share", "qt-muse", "queued");

/** 実行が続いていても、これより長く会話に入らない文は消えたとみなす */
export const QUEUED_REPLY_MAX_WAIT_MS = 30 * 60_000;

export interface QueuedReply {
  text: string;
  at: string;
  baseline?: readonly string[];
}

export type QueuedVerdict =
  | { kind: "landed" }
  | { kind: "waiting" }
  | { kind: "lost"; head: string };

/** 控えた文が、いま読んだ会話に入ったか・まだ待つか・消えたかを決める */
export function queuedReplyVerdict(
  queued: QueuedReply,
  window: RawWindow,
  running: boolean,
  now: Date,
): QueuedVerdict {
  if (queued.baseline && freshHumanReply(queued.baseline, window, queued.text))
    return { kind: "landed" };
  const age = now.getTime() - new Date(queued.at).getTime();
  if (running && !(age > QUEUED_REPLY_MAX_WAIT_MS)) return { kind: "waiting" };
  const head =
    queued.text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return { kind: "lost", head: head.slice(0, 80) };
}

function pathOf(taskUrl: string): string | null {
  const id = threadIdFromUrl(taskUrl);
  return id ? join(QUEUED_DIR, `${id}.json`) : null;
}

export function readQueuedReplies(taskUrl: string): QueuedReply[] {
  const path = pathOf(taskUrl);
  if (!path) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { items?: unknown };
    return Array.isArray(raw.items)
      ? raw.items.filter(
          (v): v is QueuedReply =>
            typeof v === "object" &&
            v !== null &&
            typeof (v as QueuedReply).text === "string" &&
            typeof (v as QueuedReply).at === "string" &&
            ((v as QueuedReply).baseline === undefined ||
              (Array.isArray((v as QueuedReply).baseline) &&
                ((v as QueuedReply).baseline?.every((id) => typeof id === "string") ?? false))),
        )
      : [];
  } catch {
    return [];
  }
}

export function writeQueuedReplies(taskUrl: string, items: readonly QueuedReply[]): void {
  const path = pathOf(taskUrl);
  if (!path) return;
  if (items.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(QUEUED_DIR, { recursive: true });
  writeFileSync(path, JSON.stringify({ items }));
}

export function recordQueuedReply(
  taskUrl: string,
  text: string,
  baseline: readonly string[],
  at: Date = new Date(),
): void {
  writeQueuedReplies(taskUrl, [
    ...readQueuedReplies(taskUrl).filter((q) => q.text !== text),
    { text, at: at.toISOString(), baseline },
  ]);
}

/** 控えをいまの会話と照らし、入ったものと消えたものを控えから外して、消えた文の頭を返す */
export function settleQueuedReplies(
  taskUrl: string,
  window: RawWindow,
  running: boolean,
  now: Date = new Date(),
): string[] {
  const queued = readQueuedReplies(taskUrl);
  if (queued.length === 0) return [];
  const lost: string[] = [];
  const keep: QueuedReply[] = [];
  for (const q of queued) {
    const verdict = queuedReplyVerdict(q, window, running, now);
    if (verdict.kind === "waiting") keep.push(q);
    if (verdict.kind === "lost") lost.push(verdict.head);
  }
  writeQueuedReplies(taskUrl, keep);
  return lost;
}
