// 画面の描画 (CN-04, CN-11)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
// 純粋関数だけを置き、client.ts (ブラウザ) とテストの両方から使う。
import {
  type ConductorState,
  type ConsoleConversationItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  consoleCounts,
  isConductorStale,
  isStalled,
  isWaitingOnHuman,
  truncateLines,
} from "@quartetto/core/pure/console";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 時刻は日本時間で表示する (CN-11) */
export function formatJst(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** 時刻を hh:mm (日本時間) で表示する (CN-14, CN-15) */
export function formatHm(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** CN-15: 帯に出す Conductor の様子。heartbeat が 5 分より古ければ「止まっている」を目立たせる */
export function conductorStatusText(conductor: ConductorState | null, now: Date): string {
  if (!conductor) return "";
  if (isConductorStale(conductor, now)) return "Conductor が止まっている";
  if (conductor.state === "working") {
    return conductor.turn_started_at
      ? `Conductor：作業中（${formatHm(conductor.turn_started_at)} から）`
      : "Conductor：作業中";
  }
  return conductor.turn_completed_at
    ? `Conductor：待機中（最後の返事 ${formatHm(conductor.turn_completed_at)}）`
    : "Conductor：待機中";
}

/** CN-14: 送信の直後に読み直しを待たず一覧へ足すための楽観的な1件 */
export function optimisticMessage(text: string, now: Date): ConsoleConversationItem {
  return {
    kind: "message",
    id: `local_${now.getTime()}`,
    text,
    created_at: now.toISOString(),
    action: "note",
    ref: null,
    picked_at: null,
    source: "console",
  };
}

export interface LocalSendState {
  items: ConsoleConversationItem[];
  error: string | null;
}

/** 会話の1件の HTML (CN-14) */
export function renderConversationItem(item: ConsoleConversationItem): string {
  if (item.kind === "reply") {
    const full = item.text ?? "";
    const { text: head, truncated } = truncateLines(full, 20);
    if (!truncated) {
      return `<div class="card reply"><p class="meta">Conductor ${formatJst(item.created_at)}</p><p class="reply-text">${escapeHtml(full)}</p></div>`;
    }
    return (
      `<div class="card reply"><p class="meta">Conductor ${formatJst(item.created_at)}</p>` +
      `<p class="reply-text">${escapeHtml(head)}</p>` +
      `<details><summary>全文を見る</summary><p class="reply-text">${escapeHtml(full)}</p></details></div>`
    );
  }
  const status = item.picked_at ? `受け取り済み ${formatHm(item.picked_at)}` : "未読";
  const from = item.source === "chat" ? " アプリから" : "";
  const head = [item.action ?? "", item.ref ?? ""].filter((p) => p.length > 0).join(" ");
  const body = item.text ?? "";
  return (
    `<div class="card message"><p class="meta">${formatJst(item.created_at)} ${escapeHtml(status)}${escapeHtml(from)}${head ? ` ・ ${escapeHtml(head)}` : ""}</p>` +
    `<p>${escapeHtml(body)}</p></div>`
  );
}

/** 「Conductor との会話」の HTML (CN-14)。古いものを上、新しいものを下に直近50件 */
export function renderConversationHtml(
  items: ConsoleConversationItem[],
  local?: LocalSendState,
): string {
  const parts: string[] = ["<section><h2>Conductor との会話</h2>"];
  const all = [...items, ...(local?.items ?? [])].slice(-50);
  if (all.length === 0) parts.push(`<p class="empty">会話はまだありません</p>`);
  for (const item of all) parts.push(renderConversationItem(item));
  if (local?.error) {
    parts.push(`<p class="send-error">送信に失敗しました：${escapeHtml(local.error)}</p>`);
  }
  parts.push(
    `<form data-note-form><input type="text" data-note-text placeholder="Conductor への一言">` +
      `<button type="submit">note を送る</button></form>`,
  );
  parts.push("</section>");
  return parts.join("\n");
}

/** 最後の更新からの経過時間 */
export function elapsedText(updatedAt: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(updatedAt)) / 60_000));
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間${mins % 60}分前`;
  return `${Math.floor(hours / 24)}日前`;
}

/** PR の ref (owner/repo#123) から GitHub の PR へのリンクを作る。作れなければ null */
export function prUrl(ref: string): string | null {
  if (ref.startsWith("https://")) return ref;
  const m = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(ref);
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : null;
}

export interface ConsoleViewModel {
  counts: { waiting: number; running: number; stalled: number };
  questions: ConsoleSnapshot["agenda"];
  approvedPrs: ConsoleSnapshot["prs"];
  waitingTasks: ConsoleTaskItem[];
  tasksByProject: { project: string; tasks: ConsoleTaskItem[] }[];
  events: ConsoleSnapshot["events"];
  conversation: ConsoleConversationItem[];
  conductor: ConductorState | null;
  conductorText: string;
  conductorStale: boolean;
}

export function buildViewModel(snapshot: ConsoleSnapshot, now: Date): ConsoleViewModel {
  const questions = snapshot.agenda.filter(
    (a) => a.status === "open" && a.kind === "question_to_human",
  );
  const approvedPrs = snapshot.prs.filter((p) => p.state === "approved");
  const waitingTasks = snapshot.tasks.filter(isWaitingOnHuman);
  const byProject = new Map<string, ConsoleTaskItem[]>();
  for (const task of snapshot.tasks) {
    const key = task.project_id ?? "(プロジェクトなし)";
    byProject.set(key, [...(byProject.get(key) ?? []), task]);
  }
  return {
    counts: consoleCounts(snapshot, now),
    questions,
    approvedPrs,
    waitingTasks,
    tasksByProject: [...byProject.entries()].map(([project, tasks]) => ({ project, tasks })),
    events: snapshot.events.slice(0, 30),
    conversation: (snapshot.conversation ?? []).slice(-50),
    conductor: snapshot.conductor ?? null,
    conductorText: conductorStatusText(snapshot.conductor ?? null, now),
    conductorStale: isConductorStale(snapshot.conductor ?? null, now),
  };
}

function taskButtons(task: ConsoleTaskItem): string {
  const ref = escapeHtml(task.id);
  return `<span class="actions"><button data-action="go" data-ref="${ref}">進めて</button><button data-action="stop" data-ref="${ref}">止めて</button><button data-action="retry" data-ref="${ref}">やり直して</button></span>`;
}

function executorFor(snapshot: ConsoleSnapshot, task: ConsoleTaskItem): string {
  const lease = snapshot.leases.find((l) => l.task_id === task.id);
  if (!lease) return "";
  const status = lease.latest_worker_status ? ` / Worker: ${lease.latest_worker_status}` : "";
  return `実行先: ${lease.executor_id}${status}`;
}

/** 画面全体の HTML (CN-04 の並び)。帯のすぐ下に会話 (CN-14) を置く */
export function renderConsoleHtml(
  snapshot: ConsoleSnapshot,
  now: Date,
  local?: LocalSendState,
): string {
  const vm = buildViewModel(snapshot, now);
  const parts: string[] = [];
  const conductor = vm.conductorText
    ? ` <span class="conductor${vm.conductorStale ? " conductor-stale" : ""}">${escapeHtml(vm.conductorText)}</span>`
    : "";
  parts.push(
    `<header class="band">判断待ち ${vm.counts.waiting} ・ 稼働中 ${vm.counts.running} ・ 止まっている ${vm.counts.stalled}${conductor}</header>`,
  );
  parts.push(renderConversationHtml(vm.conversation, local));
  parts.push("<section><h2>判断待ち</h2>");
  if (vm.questions.length === 0 && vm.approvedPrs.length === 0 && vm.waitingTasks.length === 0) {
    parts.push(`<p class="empty">判断待ちはありません</p>`);
  }
  for (const q of vm.questions) {
    parts.push(`<div class="card question"><p>${escapeHtml(q.content)}</p>`);
    if (q.options.length > 0) {
      for (const opt of q.options) {
        parts.push(
          `<button data-action="answer" data-ref="${escapeHtml(q.id)}" data-text="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`,
        );
      }
    } else {
      parts.push(
        `<input type="text" data-answer-input="${escapeHtml(q.id)}" placeholder="回答を入力">` +
          `<button data-action="answer-input" data-ref="${escapeHtml(q.id)}">送る</button>`,
      );
    }
    parts.push("</div>");
  }
  for (const pr of vm.approvedPrs) {
    const url = prUrl(pr.ref);
    const link = url ? ` <a href="${escapeHtml(url)}">GitHub</a>` : "";
    parts.push(`<div class="card pr">PR ${escapeHtml(pr.ref)} はマージ可です${link}</div>`);
  }
  for (const task of vm.waitingTasks) {
    parts.push(
      `<div class="card waiting">タスク「${escapeHtml(task.title)}」が人間の判断を待っています ${taskButtons(task)}</div>`,
    );
  }
  parts.push("</section>");
  parts.push("<section><h2>進行中</h2>");
  if (vm.tasksByProject.length === 0) parts.push(`<p class="empty">進行中のタスクはありません</p>`);
  for (const group of vm.tasksByProject) {
    parts.push(`<h3>${escapeHtml(group.project)}</h3>`);
    for (const task of group.tasks) {
      const stalled = isStalled(task.updated_at, now);
      const badge = stalled ? ` <span class="stalled">止まっている</span>` : "";
      const meta = executorFor(snapshot, task);
      parts.push(
        `<div class="card task${stalled ? " is-stalled" : ""}"><p>${escapeHtml(task.title)} (${escapeHtml(task.status)})${badge}</p>` +
          `<p class="meta">${meta ? `${escapeHtml(meta)} ・ ` : ""}最終更新 ${elapsedText(task.updated_at, now)} (${formatJst(task.updated_at)})</p>` +
          `${taskButtons(task)}</div>`,
      );
    }
  }
  parts.push("</section>");
  parts.push("<section><h2>最近の出来事</h2>");
  for (const ev of vm.events) {
    parts.push(
      `<p class="event">${formatJst(ev.created_at)} ${escapeHtml(ev.type)} ${escapeHtml(JSON.stringify(ev.payload))}</p>`,
    );
  }
  parts.push("</section>");
  return parts.join("\n");
}
