// 画面の描画 (CN-11, CN-19〜CN-23)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
// 純粋関数だけを置き、client.ts (ブラウザ) とテストの両方から使う。
import {
  type ConductorState,
  type ConsoleConversationItem,
  type ConsoleExecutorDetail,
  type ConsoleRoute,
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  type ConsoleTaskItem,
  activeLeaseForTask,
  consoleCounts,
  filterConsoleEvents,
  formatEventPayload,
  isConductorStale,
  isTaskStalled,
  isWaitingOnHuman,
  parseRoute,
  routeHash,
  taskStatusLabel,
  truncateLines,
  workerStatusLabel,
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

/** CN-15: サイドバー最上部に出す Conductor の様子。heartbeat が 5 分より古ければ「止まっている」を目立たせる */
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

export interface SidebarProject {
  id: string | null;
  name: string;
  href: string;
  taskCount: number;
  stalledCount: number;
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
  sidebarProjects: SidebarProject[];
}

function openTasks(snapshot: ConsoleSnapshot): ConsoleTaskItem[] {
  // Hub の tasks() は done / cancelled を除くが、snapshot の形だけでも同じ数え方にする (CN-23)
  return snapshot.tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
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
  const tasks = openTasks(snapshot);
  const sidebarProjects: SidebarProject[] = (snapshot.projects ?? []).map((p) => {
    const own = tasks.filter((t) => t.project_id === p.id);
    return {
      id: p.id,
      name: p.name,
      href: routeHash({ kind: "project", projectId: p.id }),
      taskCount: own.length,
      stalledCount: own.filter((t) => isTaskStalled(t, snapshot.leases, now)).length,
    };
  });
  const noneTasks = tasks.filter((t) => t.project_id === null);
  sidebarProjects.push({
    id: null,
    name: "プロジェクト無し",
    href: routeHash({ kind: "project-none" }),
    taskCount: noneTasks.length,
    stalledCount: noneTasks.filter((t) => isTaskStalled(t, snapshot.leases, now)).length,
  });
  return {
    counts: consoleCounts(snapshot, now),
    questions,
    approvedPrs,
    waitingTasks,
    tasksByProject: [...byProject.entries()].map(([project, list]) => ({ project, tasks: list })),
    events: filterConsoleEvents(snapshot.events),
    conversation: (snapshot.conversation ?? []).slice(-50),
    conductor: snapshot.conductor ?? null,
    conductorText: conductorStatusText(snapshot.conductor ?? null, now),
    conductorStale: isConductorStale(snapshot.conductor ?? null, now),
    sidebarProjects,
  };
}

/** CN-06 のボタン。CN-21: active な lease を持つタスクにだけ付ける */
function taskButtons(task: ConsoleTaskItem, snapshot: ConsoleSnapshot): string {
  if (!activeLeaseForTask(task, snapshot.leases)) return "";
  const ref = escapeHtml(task.id);
  return `<span class="actions"><button data-action="go" data-ref="${ref}">進めて</button><button data-action="stop" data-ref="${ref}">止めて</button><button data-action="retry" data-ref="${ref}">やり直して</button></span>`;
}

function executorFor(snapshot: ConsoleSnapshot, task: ConsoleTaskItem): string {
  const lease = snapshot.leases.find((l) => l.task_id === task.id);
  if (!lease) return "";
  const status = lease.latest_worker_status
    ? ` / Worker: ${workerStatusLabel(lease.latest_worker_status)}`
    : "";
  return `実行先: ${lease.executor_id}${status}`;
}

/** CN-22: 出来事の1件。payload は1行120字に切り、全文はタップで開く */
export function renderEventHtml(event: ConsoleSnapshot["events"][number]): string {
  const short = formatEventPayload(event.payload);
  const full = JSON.stringify(event.payload);
  const details =
    full === short
      ? ""
      : `<details><summary>全文を見る</summary><p class="event-full">${escapeHtml(full)}</p></details>`;
  return `<div class="event"><p>${formatJst(event.created_at)} ${escapeHtml(event.type)} ${escapeHtml(short)}</p>${details}</div>`;
}

function renderEventsHtml(events: ConsoleSnapshot["events"]): string {
  const filtered = filterConsoleEvents(events);
  if (filtered.length === 0) return `<p class="empty">出来事はありません</p>`;
  return filtered.map(renderEventHtml).join("\n");
}

/** CN-21: 判断待ちのタスク。notes の全文を改行を保って見せ、「済んだ」と「返事を書く」を付ける */
function renderWaitingTaskHtml(task: ConsoleTaskItem): string {
  const ref = escapeHtml(task.id);
  return (
    `<div class="card waiting"><p>タスク「${escapeHtml(task.title)}」が人間の判断を待っています</p>` +
    `<p class="notes-full">${escapeHtml(task.notes)}</p>` +
    `<span class="actions"><button data-action="go" data-ref="${ref}" data-text="済んだ">済んだ</button></span>` +
    `<span class="reply-box"><input type="text" data-task-note-input="${ref}" placeholder="返事を書く">` +
    `<button data-action="task-note" data-ref="${ref}">返事を書く</button></span></div>`
  );
}

/** CN-23 (1): 会話の上に固定する判断待ち */
function renderPinnedWaitingHtml(vm: ConsoleViewModel): string {
  const parts: string[] = ["<section><h2>判断待ち</h2>"];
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
  for (const task of vm.waitingTasks) parts.push(renderWaitingTaskHtml(task));
  parts.push("</section>");
  return parts.join("\n");
}

function renderTaskCardHtml(snapshot: ConsoleSnapshot, task: ConsoleTaskItem, now: Date): string {
  const stalled = isTaskStalled(task, snapshot.leases, now);
  const badge = stalled ? ` <span class="stalled">止まっている</span>` : "";
  const meta = executorFor(snapshot, task);
  return (
    `<div class="card task${stalled ? " is-stalled" : ""}"><p><a href="${routeHash({ kind: "task", taskId: task.id })}">${escapeHtml(task.title)}</a> (${escapeHtml(taskStatusLabel(task.status))})${badge}</p>` +
    `<p class="meta">${meta ? `${escapeHtml(meta)} ・ ` : ""}最終更新 ${elapsedText(task.updated_at, now)} (${formatJst(task.updated_at)})</p>` +
    `${taskButtons(task, snapshot)}</div>`
  );
}

function renderProjectHtml(snapshot: ConsoleSnapshot, now: Date, projectId: string | null): string {
  const project =
    projectId === null ? null : (snapshot.projects ?? []).find((p) => p.id === projectId);
  const name = projectId === null ? "プロジェクト無し" : (project?.name ?? projectId);
  const tasks = openTasks(snapshot).filter((t) => t.project_id === projectId);
  const parts: string[] = [`<section><h2>${escapeHtml(name ?? "")}</h2>`];
  if (tasks.length === 0) parts.push(`<p class="empty">タスクはありません</p>`);
  for (const task of tasks) parts.push(renderTaskCardHtml(snapshot, task, now));
  parts.push("</section>");
  return parts.join("\n");
}

/** CN-23: タスクの詳細。task(id) の中身を出す */
export function renderTaskDetailHtml(detail: ConsoleTaskDetail, now: Date): string {
  const { task } = detail;
  const parts: string[] = [`<section><h2>${escapeHtml(task.title)}</h2>`];
  parts.push(
    `<p class="meta">状態: ${escapeHtml(taskStatusLabel(task.status))} ・ 最終更新 ${formatJst(task.updated_at)}</p>`,
  );
  parts.push(`<p class="notes-full">${escapeHtml(task.notes)}</p>`);
  parts.push("<h3>lease と実行先</h3>");
  if (detail.leases.length === 0) parts.push(`<p class="empty">lease はありません</p>`);
  for (const lease of detail.leases) {
    const status = lease.latest_worker_status
      ? ` ・ Worker: ${escapeHtml(workerStatusLabel(lease.latest_worker_status))}`
      : "";
    parts.push(
      `<div class="card lease"><p>${escapeHtml(lease.id)} ・ 実行先: ${escapeHtml(lease.executor_id)}${status}</p></div>`,
    );
  }
  parts.push("<h3>artifact</h3>");
  if (detail.artifacts.length === 0) parts.push(`<p class="empty">artifact はありません</p>`);
  for (const a of detail.artifacts) {
    parts.push(
      `<div class="card artifact"><p>${escapeHtml(a.kind)} ${escapeHtml(a.ref)}${a.state ? ` (${escapeHtml(a.state)})` : ""}</p></div>`,
    );
  }
  parts.push("<h3>直近のイベント</h3>");
  parts.push(renderEventsHtml(detail.events));
  parts.push("</section>");
  return parts.join("\n");
}

function connectionText(executor: ConsoleSnapshot["executors"][number]): string {
  if (!executor.ssh_host) return "";
  return executor.agent_connected ? "接続中" : "切断";
}

function renderExecutorCardHtml(
  snapshot: ConsoleSnapshot,
  executor: ConsoleSnapshot["executors"][number],
): string {
  const conn = connectionText(executor);
  const activeLeases = snapshot.leases.filter(
    (l) => l.executor_id === executor.id && l.status === "active",
  );
  const leaseText =
    activeLeases.length > 0
      ? activeLeases.map((l) => `${l.id}${l.task_id ? ` (タスク ${l.task_id})` : ""}`).join("、")
      : "なし";
  return (
    `<div class="card executor"><p><a href="${routeHash({ kind: "resource", executorId: executor.id })}">${escapeHtml(executor.name)}</a> (${escapeHtml(executor.kind)})${conn ? ` ・ ${escapeHtml(conn)}` : ""}</p>` +
    `<p class="meta">active な lease: ${escapeHtml(leaseText)} ・ 上限: ${executor.max_concurrency ?? "なし"} ・ ${executor.enabled ? "有効" : "無効"}</p></div>`
  );
}

/** CN-23 (3): リソースの一覧。executors と pools */
function renderResourcesHtml(snapshot: ConsoleSnapshot, now: Date): string {
  const parts: string[] = ["<section><h2>リソース</h2><h3>実行先</h3>"];
  if ((snapshot.executors ?? []).length === 0)
    parts.push(`<p class="empty">実行先はありません</p>`);
  for (const executor of snapshot.executors ?? []) {
    parts.push(renderExecutorCardHtml(snapshot, executor));
  }
  parts.push("<h3>pool</h3>");
  if ((snapshot.pools ?? []).length === 0) parts.push(`<p class="empty">pool はありません</p>`);
  for (const pool of snapshot.pools ?? []) {
    const paused = pool.paused_until
      ? `一時停止中（${formatJst(pool.paused_until)} まで）`
      : "一時停止なし";
    parts.push(
      `<div class="card pool"><p>${escapeHtml(pool.id)}</p><p class="meta">上限: ${pool.capacity ?? "なし"} ・ 使用数: ${pool.active} ・ ${escapeHtml(paused)}</p></div>`,
    );
  }
  parts.push("</section>");
  return parts.join("\n");
}

/** CN-23: 実行先の詳細。active な lease と直近の lease.* / worker.status の出来事 */
export function renderExecutorDetailHtml(detail: ConsoleExecutorDetail, now: Date): string {
  const { executor } = detail;
  const conn = connectionText(executor);
  const parts: string[] = [`<section><h2>${escapeHtml(executor.name)}</h2>`];
  parts.push(
    `<p class="meta">種類: ${escapeHtml(executor.kind)}${conn ? ` ・ つながり: ${escapeHtml(conn)}` : ""} ・ 上限: ${executor.max_concurrency ?? "なし"} ・ ${executor.enabled ? "有効" : "無効"}</p>`,
  );
  parts.push("<h3>active な lease</h3>");
  if (detail.leases.length === 0) parts.push(`<p class="empty">active な lease はありません</p>`);
  for (const lease of detail.leases) {
    parts.push(
      `<div class="card lease"><p>${escapeHtml(lease.id)}${lease.task_id ? ` ・ タスク ${escapeHtml(lease.task_id)}` : ""}</p></div>`,
    );
  }
  parts.push("<h3>直近の出来事</h3>");
  parts.push(renderEventsHtml(detail.events));
  parts.push("</section>");
  return parts.join("\n");
}

/** CN-23: サイドバー。最上部に Conductor の様子、その下は Conductor・プロジェクト・リソースの3つだけ */
function renderSidebarHtml(vm: ConsoleViewModel, route: ConsoleRoute): string {
  const parts: string[] = [];
  parts.push(`<aside class="sidebar" data-sidebar>`);
  if (vm.conductorText) {
    parts.push(
      `<p class="conductor${vm.conductorStale ? " conductor-stale" : ""}">${escapeHtml(vm.conductorText)}</p>`,
    );
  }
  parts.push("<nav>");
  parts.push(
    `<a class="nav-item${route.kind === "conductor" ? " is-active" : ""}" data-nav="conductor" href="#/conductor">Conductor <span class="badge">判断待ち ${vm.counts.waiting}</span></a>`,
  );
  parts.push(`<p class="nav-label">プロジェクト</p>`);
  for (const p of vm.sidebarProjects) {
    const active =
      (route.kind === "project" && route.projectId === p.id) ||
      (route.kind === "project-none" && p.id === null);
    parts.push(
      `<a class="nav-item${active ? " is-active" : ""}" data-nav="project" href="${p.href}">${escapeHtml(p.name)} <span class="badge">タスク ${p.taskCount}</span> <span class="badge">止まっている ${p.stalledCount}</span></a>`,
    );
  }
  parts.push(
    `<a class="nav-item${route.kind === "resources" || route.kind === "resource" ? " is-active" : ""}" data-nav="resources" href="#/resources">リソース</a>`,
  );
  parts.push("</nav></aside>");
  return parts.join("\n");
}

export interface RenderOptions {
  route?: ConsoleRoute | string;
  taskDetail?: ConsoleTaskDetail | null;
  executorDetail?: ConsoleExecutorDetail | null;
}

/** 画面全体の HTML (CN-23 の2列)。帯を画面の最上部に置き (CN-20)、本体はサイドバーで選んだもの1つだけを見せる */
export function renderConsoleHtml(
  snapshot: ConsoleSnapshot,
  now: Date,
  local?: LocalSendState,
  options?: RenderOptions,
): string {
  const vm = buildViewModel(snapshot, now);
  const route: ConsoleRoute =
    typeof options?.route === "string"
      ? parseRoute(options.route)
      : (options?.route ?? { kind: "conductor" });
  const parts: string[] = [];
  // CN-23: ハンバーガーボタンは帯の左端 (同じ行) に置く。768px 以上では CSS で出さない
  parts.push(
    `<header class="band"><button type="button" class="hamburger" data-hamburger aria-label="メニュー">☰</button>判断待ち ${vm.counts.waiting} ・ 稼働中 ${vm.counts.running} ・ 止まっている ${vm.counts.stalled}</header>`,
  );
  parts.push(`<div class="layout">`);
  parts.push(renderSidebarHtml(vm, route));
  parts.push(`<main class="main">`);
  switch (route.kind) {
    case "conductor":
      parts.push(renderPinnedWaitingHtml(vm));
      parts.push(renderConversationHtml(vm.conversation, local));
      break;
    case "project":
      parts.push(renderProjectHtml(snapshot, now, route.projectId));
      break;
    case "project-none":
      parts.push(renderProjectHtml(snapshot, now, null));
      break;
    case "task": {
      if (options?.taskDetail) {
        parts.push(renderTaskDetailHtml(options.taskDetail, now));
      } else {
        const task = snapshot.tasks.find((t) => t.id === route.taskId);
        if (task) {
          parts.push(
            renderTaskDetailHtml(
              {
                task,
                leases: snapshot.leases.filter((l) => l.task_id === task.id),
                artifacts: [],
                events: snapshot.events.filter((e) => e.task_id === task.id),
              },
              now,
            ),
          );
        } else {
          parts.push(
            `<section><h2>タスク</h2><p class="empty">タスクが見つかりません</p></section>`,
          );
        }
      }
      break;
    }
    case "resources":
      parts.push(renderResourcesHtml(snapshot, now));
      break;
    case "resource": {
      if (options?.executorDetail) {
        parts.push(renderExecutorDetailHtml(options.executorDetail, now));
      } else {
        const executor = (snapshot.executors ?? []).find((e) => e.id === route.executorId);
        if (executor) {
          const leases = snapshot.leases.filter((l) => l.executor_id === executor.id);
          parts.push(
            renderExecutorDetailHtml(
              {
                executor,
                leases,
                events: snapshot.events.filter((e) => leases.some((l) => l.id === e.lease_id)),
              },
              now,
            ),
          );
        } else {
          parts.push(
            `<section><h2>リソース</h2><p class="empty">実行先が見つかりません</p></section>`,
          );
        }
      }
      break;
    }
  }
  parts.push("</main></div>");
  return parts.join("\n");
}
