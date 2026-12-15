import type { WorkerProfile } from "./agent-catalog.js";
import { resolveAdapterKind, workerProfile } from "./worker-profile.js";

export const INSTRUCTION_MAX_CHARS = 8000;
export const INSTRUCTION_HISTORY_LIMIT = 50;
export const DELIVERY_TIMEOUT_MS = 5 * 60_000;
export type InstructionTiming = WorkerProfile["send"];
export type DeliveryResult = "delivered" | "failed" | "unknown";
export interface InstructionInput {
  request_id: string;
  lease_id: string;
  task_id: string;
  text: string;
}
export interface WorkerInstruction extends InstructionInput {
  timing: InstructionTiming;
  state: "queued" | "sending" | DeliveryResult;
  detail: string | null;
  created_at: string;
  updated_at: string;
}
export interface ClaimedInstruction extends WorkerInstruction {
  delivery_id: string;
}

type SessionRef = Record<string, unknown> | null;

export function sessionInstructionTiming(profile: WorkerProfile, ref?: SessionRef) {
  // 起動時に入力を閉じた CLI は、設定を更新しても実行中に入力を受け取れない。
  if (profile.session === "cli" && ref?.run_dir && ref.live_input !== true) return "after_turn";
  return profile.send;
}

export function instructionTiming(agentKind: string, hostStart?: string, ref?: SessionRef) {
  const profile = workerProfile(resolveAdapterKind(agentKind, agentKind, hostStart));
  return profile && sessionInstructionTiming(profile, ref);
}

export function canDeliverInstruction(timing: InstructionTiming, state: string) {
  return state !== "usage_limited" && (timing === "midway" || state !== "working");
}

export function instructionStateLabel(item: Pick<WorkerInstruction, "state" | "timing">) {
  switch (item.state) {
    case "queued":
      return item.timing === "after_turn" ? "次のターン待ち" : "送信待ち";
    case "sending":
      return "送信中";
    case "delivered":
      return "引き渡し済み";
    case "failed":
      return "送信失敗";
    case "unknown":
      return "受け渡し未確認";
  }
}
