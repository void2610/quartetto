import type { AutoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import type { Caps } from "./caps.js";
import { state } from "./state.js";
import type { EnqueueInput, WakeRecheck } from "./wake-queue.js";

export interface HubEvent {
  seq: number;
  type: string;
  task_id: string | null;
  lease_id: string | null;
  payload: Record<string, unknown>;
}

export interface ActiveLease {
  id: string;
  agent_id: string;
  project_id: string;
  task_id: string | null;
  acquired_at?: string;
  instruction_pending?: number;
  host_id?: string | null;
  external_ref?: { work_kind?: string; organizer?: boolean; runner_request_id?: string } | null;
}

export interface WakeDeps {
  /** WK-03: アダプターの status 取得 (もう1台の Mac で差し込む)。未設定なら Hub イベントだけで回す */
  getExecStatus?: (lease: ActiveLease) => Promise<{
    state: string;
    runner_status?: string;
    runner_control?: string;
    questions?: string[];
    note?: string;
    reason?: string;
    last_activity_at?: string;
    published_artifacts?: { ref: string; title?: string }[];
    stop_visible?: boolean | null;
    busy?: boolean | null;
    panel_status?: string | null;
    panel_state?: "unknown";
    last_message_head?: string | null;
    thread_open_items?: number | null;
    panel_active_last?: string | null;
    report?: {
      status?: string;
      summary?: string;
      pr?: string | null;
      branch?: string | null;
      questions?: string[];
      artifacts?: { kind: string; ref: string }[];
    };
    observed_epoch?: number;
    observed_at?: number;
    deliverable_waiting?: boolean;
    approval_waiting?: boolean;
    permission_request?: string;
    permission_chat_title?: string;
  } | null>;
  /** FIX-11: 報告のやり直しを求める送信 (register が差し込む) */
  sendExec?: (lease: ActiveLease, text: string) => Promise<void>;
  /**
   * 自動で押してよい表に合う承認を、Conductor を起こさずに押す (register が差し込む)。
   * 押したサイドチャットの見出しが分かれば返す。押せなければ例外にする
   */
  approveAutoExec?: (
    lease: ActiveLease,
    approval: AutoPermissionApproval,
  ) => Promise<{ chat_title: string | null; card_kind?: string; button?: string }>;
  /** 停滞した Worker へ作業を止めずに送る急かし。無ければ sendExec で送る */
  nudgeExec?: (lease: ActiveLease, text: string) => Promise<void>;
}

export interface WakeTickResult {
  appended: number;
  woke: boolean;
  notified: boolean;
  resent: number;
}

export interface WakeContext {
  caps: Caps;
  hubUrl: string;
  deps: WakeDeps;
  now: Date;
  t: number;
  fetch: Caps["fetch"];
  result: WakeTickResult;
  appendLines: string[];
  add: (input: EnqueueInput) => void;
  info: (kind: string, ref: string, action: string, text: string, recheck?: WakeRecheck) => void;
  leaseOpen: (lease: string) => WakeRecheck;
}

export type ObservedWorker = NonNullable<
  Awaited<ReturnType<NonNullable<WakeDeps["getExecStatus"]>>>
>;

export interface WakeMonitor {
  run: (ctx: WakeContext) => Promise<void>;
  enabled?: (ctx: WakeContext) => boolean;
  interval?: { key: Extract<keyof typeof state, `${string}CheckedAt`>; ms: number };
}

export function due(last: number | null, now: number, interval: number) {
  return last === null || now < last || now - last >= interval;
}

export async function runMonitors(monitors: readonly WakeMonitor[], ctx: WakeContext) {
  // イベントを先に処理し、後の監視でも同じ見回りで届いた報告を参照する
  for (const monitor of monitors) {
    if (monitor.enabled && !monitor.enabled(ctx)) continue;
    if (monitor.interval) {
      const { key, ms } = monitor.interval;
      const last = state[key];
      if (!due(last, ctx.t, ms)) continue;
      state[key] = ctx.t;
    }
    await monitor.run(ctx);
  }
}

export const waitingPrs = (): string =>
  state.stuckCiPrs.length > 0 ? `。待っている PR：${state.stuckCiPrs.join("、")}` : "";

export const STATUS_ERROR_HEAD = 200;
