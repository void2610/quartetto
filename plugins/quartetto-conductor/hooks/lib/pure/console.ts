// Console (15節) の型と検証。外部依存なし (MR-02: mod へコピーされる)。
// RPC の入出力の型は Hub と Console がここで共有する (CN-09)。
import type { SummaryResponse } from "./summary.js";

export const CONSOLE_MESSAGE_ACTIONS = ["answer", "go", "stop", "retry", "note"] as const;
export type ConsoleMessageAction = (typeof CONSOLE_MESSAGE_ACTIONS)[number];

/** console_messages の1件 (CN-07)。id は con_ + 16進16桁 */
export interface ConsoleMessage {
  id: string;
  action: ConsoleMessageAction;
  ref: string | null;
  text: string | null;
  created_at: string;
  picked_at: string | null;
}

/** CN-06 の書き込み入力。人間から Conductor への伝言だけ */
export interface ConsoleMessageCreate {
  action: ConsoleMessageAction;
  ref?: string | null;
  text?: string | null;
}

/** agenda の1件 (CN-05)。options は question_to_human の選択肢 (CN-07) */
export interface ConsoleAgendaItem {
  id: string;
  kind: string;
  content: string;
  ref: string | null;
  due_at: string | null;
  status: string;
  options: string[];
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface ConsoleTaskItem {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  title: string;
  status: string;
  notes: string;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/** active な lease と、その最新の worker.status (CN-05) */
export interface ConsoleLeaseItem {
  id: string;
  executor_id: string;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: Record<string, unknown>;
  acquired_at: string;
  updated_at: string;
  latest_worker_status: string | null;
}

export interface ConsolePrItem {
  id: string;
  ref: string;
  state: string | null;
  task_id: string | null;
  lease_id: string | null;
  task_title: string | null;
  project_id: string | null;
  project_repo: string | null;
  updated_at: string;
}

export interface ConsoleEventItem {
  seq: number;
  task_id: string | null;
  lease_id: string | null;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/** CN-05 の読み取りをまとめた画面用のスナップショット */
export interface ConsoleSnapshot {
  summary: SummaryResponse;
  agenda: ConsoleAgendaItem[];
  tasks: ConsoleTaskItem[];
  leases: ConsoleLeaseItem[];
  prs: ConsolePrItem[];
  events: ConsoleEventItem[];
}

/** Console が Hub の ConsoleApi (WorkerEntrypoint) に対して使う RPC の形 (CN-03, CN-05, CN-06) */
export interface ConsoleApiShape {
  summary(): Promise<SummaryResponse>;
  agenda(): Promise<ConsoleAgendaItem[]>;
  tasks(): Promise<ConsoleTaskItem[]>;
  leases(): Promise<ConsoleLeaseItem[]>;
  prs(): Promise<ConsolePrItem[]>;
  events(): Promise<ConsoleEventItem[]>;
  snapshot(): Promise<ConsoleSnapshot>;
  postMessage(input: ConsoleMessageCreate): Promise<ConsoleMessage>;
}

/** agenda の options の検証 (CN-07)。文字列の配列だけを受け付ける */
export function validateAgendaOptions(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ["options: 配列でなければならない"];
  const errors: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || item.length === 0) {
      errors.push(`options[${i}]: 空でない文字列でなければならない`);
    }
  });
  return errors;
}

export function parseAgendaOptions(value: unknown): string[] {
  return validateAgendaOptions(value).length === 0 && Array.isArray(value) ? value : [];
}

/** CN-06 の伝言入力の検証。問題があれば理由の配列を返す */
export function validateConsoleMessageCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (
    typeof input.action !== "string" ||
    !(CONSOLE_MESSAGE_ACTIONS as readonly string[]).includes(input.action)
  ) {
    errors.push(`$.action: ${CONSOLE_MESSAGE_ACTIONS.join(" / ")} のいずれかでなければならない`);
    return errors;
  }
  const ref = input.ref;
  if (ref !== undefined && ref !== null && (typeof ref !== "string" || ref.length === 0)) {
    errors.push("$.ref: 空でない文字列でなければならない");
  }
  const text = input.text;
  if (text !== undefined && text !== null && typeof text !== "string") {
    errors.push("$.text: 文字列でなければならない");
  }
  // answer は agenda への回答なので ref と text が要る。note は自由な一言なので text が要る。
  // go / stop / retry は対象の行から送るので ref が要る。
  if (
    input.action === "answer" ||
    input.action === "go" ||
    input.action === "stop" ||
    input.action === "retry"
  ) {
    if (typeof ref !== "string" || ref.length === 0)
      errors.push("$.ref: この action には ref が要る");
  }
  if (input.action === "answer" || input.action === "note") {
    if (typeof text !== "string" || text.length === 0)
      errors.push("$.text: この action には text が要る");
  }
  return errors;
}

/** CN-04 (3): 最後の更新から30分以上変化が無いものを「止まっている」とする */
export const STALLED_AFTER_MS = 30 * 60_000;

export function isStalled(updatedAt: string, now: Date): boolean {
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) && now.getTime() - t >= STALLED_AFTER_MS;
}

/** CN-04 (2) の判断待ちに当たるタスクか (status が waiting で data.waiting_on が human) */
export function isWaitingOnHuman(task: ConsoleTaskItem): boolean {
  return task.status === "waiting" && task.data?.waiting_on === "human";
}

export interface ConsoleCounts {
  waiting: number;
  running: number;
  stalled: number;
}

/** CN-04 (1) 上部の帯の数。判断待ち = open の question_to_human + approved の PR + human 待ちのタスク */
export function consoleCounts(snapshot: ConsoleSnapshot, now: Date): ConsoleCounts {
  const questions = snapshot.agenda.filter(
    (a) => a.status === "open" && a.kind === "question_to_human",
  ).length;
  const approvedPrs = snapshot.prs.filter((p) => p.state === "approved").length;
  const waitingTasks = snapshot.tasks.filter(isWaitingOnHuman).length;
  return {
    waiting: questions + approvedPrs + waitingTasks,
    running: snapshot.tasks.length,
    stalled: snapshot.tasks.filter((t) => isStalled(t.updated_at, now)).length,
  };
}
