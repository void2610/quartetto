import { agentDefinition } from "./agent-catalog.js";
import type {
  ConsoleArtifactItem,
  ConsoleLeaseItem,
  ConsoleSnapshot,
  ConsoleTaskItem,
  ConsoleTaskStart,
} from "./console-types.js";
import { threadUrl } from "./worker-target.js";

export function leaseOwner(
  snapshot: Pick<ConsoleSnapshot, "agents" | "providers">,
  lease: Pick<ConsoleLeaseItem, "agent_id" | "provider_id">,
) {
  const agent = snapshot.agents?.find((a) => a.id === lease.agent_id);
  const provider = lease.provider_id && snapshot.providers?.find((p) => p.id === lease.provider_id);
  if (!provider) return { agent, name: agent?.name };
  // 提供先の登録名が「エージェント名（提供先）」なら、経過の各行には提供先だけで足りる。
  const suffix =
    agent && provider.name.startsWith(agent.name)
      ? provider.name.slice(agent.name.length).trim()
      : "";
  const short = suffix.match(/^(?:（(.+)）|\((.+)\))$/u);
  return { agent, name: short?.[1] ?? short?.[2] ?? provider.name };
}

export function leaseThreadLink(
  snapshot: Pick<ConsoleSnapshot, "agents" | "providers">,
  lease?: ConsoleLeaseItem | null,
) {
  if (lease?.status !== "active") return null;
  const def = agentDefinition(leaseOwner(snapshot, lease).agent?.kind ?? "");
  const thread = def?.profile?.thread;
  if (!def || !thread) return null;
  const url = threadUrl(thread, lease.external_ref);
  return url ? { url, label: `${def.label} で開く` } : null;
}

/** CN-19: 最後の変化から30分以上変化が無いものを「停止中」とする */
export const STALLED_AFTER_MS = 30 * 60_000;

export function isStalled(updatedAt: string, now: Date): boolean {
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) && now.getTime() - t >= STALLED_AFTER_MS;
}

/** CN-21: タスクの data.summary。文字列でなければ null */
export function taskSummary(data: Record<string, unknown> | null | undefined): string | null {
  const summary = data?.summary;
  return typeof summary === "string" && summary.length > 0 ? summary : null;
}

/** PR の artifact の ref (owner/repo#123) から番号を取る */
function prNumberOf(ref: string): string | null {
  return ref.match(/#(\d+)$/)?.[1] ?? null;
}

function startLine(start: ConsoleTaskStart, name: string) {
  if (start.status === "starting") return `${name} を起動しています`;
  if (start.status === "failed") return `${name} の作業に失敗しました`;
  switch (start.reason) {
    case "project_busy":
      return "同じプロジェクトの作業が終わるのを待っています";
    case "capacity_exceeded":
      return `${name} で次の作業を始められるまで待っています`;
    case "pool_paused":
    case "agent_disabled":
    case "provider_disabled":
      return `${name} は利用を停止しています`;
    case "usage_exhausted":
      return `${name} の利用上限が解除されるのを待っています`;
    case "project_archived":
      return "プロジェクトが保管されているため開始できません";
    case "task_changed":
      return "依頼時とタスクの状態が異なるため開始できません";
    case "requirements_unmet":
      return `${name} の実行条件を満たすホストがありません`;
    default:
      return `${name} の起動を待っています`;
  }
}

/**
 * タスクがいま何を待っているかの1行。状態のラベル (レビュー・待ち) だけでは誰の何を待つのか分からないため、
 * 担当の Worker と PR から言葉にする。workerName は動いている lease のエージェントの名前
 */
export function taskNowLine(
  task: Pick<ConsoleTaskItem, "status" | "data">,
  leases: readonly (Pick<ConsoleLeaseItem, "status"> &
    Partial<Pick<ConsoleLeaseItem, "latest_worker_status">>)[],
  artifacts: readonly Pick<ConsoleArtifactItem, "kind" | "ref" | "state">[],
  workerName: string | null,
  start?: ConsoleTaskStart,
): string {
  const active = leases.filter((l) => l.status === "active");
  const working = active.length > 0;
  if (
    start &&
    ["open", "in_progress", "interrupted"].includes(task.status) &&
    (start.status === "starting" || !working)
  ) {
    return startLine(start, workerName ?? agentDefinition(start.kind)?.label ?? "Worker");
  }
  const openPrs = artifacts
    .filter((a) => a.kind === "pr" && a.state !== "merged" && a.state !== "closed")
    .map((a) => prNumberOf(a.ref))
    .filter((n): n is string => n !== null);
  const prs = openPrs.map((n) => `#${n}`).join("・");
  switch (task.status) {
    case "deploy_waiting":
      return "本番へのデプロイ待ちです";
    case "done":
      return "完了しています";
    case "cancelled":
      return "取りやめました";
    case "review":
      if (prs) return `PR ${prs} のマージ待ちです${working ? "" : "（Worker の作業は済み）"}`;
      return "あなたのレビュー待ちです";
    case "interrupted":
      return "Worker が作業を終える前に切断されました";
  }
  if (active.length > 1) return "複数の Worker が担当しています";
  const name = workerName ?? "Worker";
  switch (active[0]?.latest_worker_status) {
    case "needs_input":
      return `${name} が返事を待っています`;
    case "usage_limited":
      return `${name} が利用上限に達しました`;
    case "held":
      return `${name} の作業を保留しています`;
    case "failed":
      return `${name} の作業が失敗しました`;
    case "finished":
      return `${name} が作業を終えました`;
  }
  if (working) return `${name} が作業しています`;
  if (task.status === "in_progress") return "担当の Worker はいません（閉じています）";
  return "まだ誰も手を付けていません";
}

/** CN-19: 「停止中」は active な lease を持つタスクだけに付け、その lease の最新の worker.status から30分以上変化が無いものとする */
export function isTaskStalled(
  task: ConsoleTaskItem,
  leases: ConsoleLeaseItem[],
  now: Date,
): boolean {
  const lease = leases.find((l) => l.task_id === task.id && l.status === "active");
  if (!lease) return false;
  // 状態が working のまま変わらなくても、いまの作業の1行が動いていれば止まっていない (CI 待ちなど)
  // worker.status がまだ無い lease は、lease の取得時刻を最後の変化として扱う
  const times = [lease.latest_worker_status_at ?? lease.acquired_at, lease.last_activity_at]
    .filter((t): t is string => typeof t === "string")
    .map((t) => Date.parse(t))
    .filter((t) => Number.isFinite(t));
  if (times.length === 0) return false;
  return isStalled(new Date(Math.max(...times)).toISOString(), now);
}

/** そのタスクの active な lease (CN-21 のボタンの有無に使う) */
export function activeLeaseForTask(
  task: ConsoleTaskItem,
  leases: ConsoleLeaseItem[],
): ConsoleLeaseItem | undefined {
  return leases.find((l) => l.task_id === task.id && l.status === "active");
}

export interface ConsoleCounts {
  waiting: number;
  running: number;
}

/** 人の返事や承認を待って止まっている担当 */
export function askingLeases(leases: readonly ConsoleLeaseItem[]): ConsoleLeaseItem[] {
  return leases.filter((l) => l.status === "active" && l.asking);
}

/** 帯の数 (CN-19)。要対応 = 返事を待つ担当、稼働中 = active な lease の数 */
export function consoleCounts(snapshot: ConsoleSnapshot): ConsoleCounts {
  return {
    // マージ可の PR は作業パネルのレビュー待ちに出すので、要対応には数えない
    waiting: askingLeases(snapshot.leases).length,
    running: snapshot.leases.filter((l) => l.status === "active").length,
  };
}

/** CN-20: タスクの状態の日本語の名前。表に無い値はそのまま出す */
export const TASK_STATUS_LABELS: Record<string, string> = {
  open: "未着手",
  in_progress: "進行中",
  review: "レビュー",
  deploy_waiting: "デプロイ待ち",
  done: "完了",
  interrupted: "中断",
  cancelled: "取り消し",
};

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABELS[status] ?? status;
}

/** CN-20: worker.status の日本語の名前。表に無い値はそのまま出す */
export const WORKER_STATUS_LABELS: Record<string, string> = {
  working: "作業中",
  needs_input: "入力待ち",
  held: "保留中",
  usage_limited: "使用量の上限",
  finished: "完了",
  failed: "失敗",
};

export function workerStatusLabel(status: string): string {
  return WORKER_STATUS_LABELS[status] ?? status;
}
