// 人間の手の作業・判断のカードを、人間の端末へ知らせる。
// 知らせる手段は Mac の ~/.claude/notify.sh (topic はそこにあり、リポジトリには置かない)。無いホストでは何もしない。
import type { Caps } from "./caps.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";

const NOTIFY_CMD = [
  "bash",
  "-c",
  'f="$HOME/.claude/notify.sh"; [ -f "$f" ] && exec bash "$f" Notification',
];
const HEAD_CHARS = 40;

interface Item {
  id: string;
  kind: "action" | "question";
  text: string;
}

const head = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > HEAD_CHARS ? `${t.slice(0, HEAD_CHARS)}…` : t;
};

/** 1通に束ねる文面。人の手の作業と判断の件数と、先頭1件の頭 */
export function notifyMessage(items: readonly Item[]): string {
  const actions = items.filter((i) => i.kind === "action");
  const questions = items.filter((i) => i.kind === "question");
  const counts = [
    actions.length > 0 ? `人の手の作業 ${actions.length}件` : "",
    questions.length > 0 ? `判断 ${questions.length}件` : "",
  ].filter(Boolean);
  const first = head(items[0]?.text ?? "");
  const rest = items.length > 1 ? " ほか" : "";
  return `${counts.join("・")}：${first}${rest}`;
}

/** まだ知らせていない open な判断のカードと人間待ちのタスクを1通で知らせる。失敗しても見回りは止めない */
export async function notifyHumanWaits(caps: Caps, hubUrl: string): Promise<number> {
  const fetch = caps.fetch;
  const [agenda, tasks] = await Promise.all([
    hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => null),
    hubGet(fetch, hubUrl, "/v1/tasks", { status: "waiting" }).catch(() => null),
  ]);
  const items: Item[] = [];
  const cards = (agenda as { items?: { id: string; kind: string; content?: string }[] } | null)
    ?.items;
  for (const a of cards ?? []) {
    if (a.kind === "question_to_human")
      items.push({ id: a.id, kind: "question", text: a.content ?? "" });
  }
  const waiting = (
    tasks as {
      items?: { id: string; title?: string; data?: Record<string, unknown> | null }[];
    } | null
  )?.items;
  for (const t of waiting ?? []) {
    if (t.data?.waiting_on !== "human") continue;
    const action = typeof t.data.human_action === "string" ? t.data.human_action : "";
    items.push({ id: t.id, kind: "action", text: action || (t.title ?? "") });
  }
  // 人の手の作業を先に出す
  items.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "action" ? -1 : 1));
  const fresh = items.filter((i) => !state.humanNotified.has(i.id));
  if (fresh.length === 0) return 0;
  for (const i of fresh) state.humanNotified.add(i.id);
  const message = notifyMessage(fresh);
  const run = await caps
    .processRun(NOTIFY_CMD, { stdin: JSON.stringify({ message }) })
    .catch(() => null);
  // notify.sh が無いときは [ -f ] が偽で exit 1。何も起きなかったので記録しない
  if (!run || run.exitCode !== 0) return 0;
  await hubPost(fetch, hubUrl, "/v1/events", {
    type: "human.notified",
    payload: { ids: fresh.map((i) => i.id), count: fresh.length },
  }).catch(() => undefined);
  return fresh.length;
}
