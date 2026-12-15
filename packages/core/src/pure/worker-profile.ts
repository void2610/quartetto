// 台とエージェントのラベルは配置条件、ここは操作を実装するアダプターの契約
import {
  AGENT_CATALOG,
  AGENT_KINDS,
  type AgentKind,
  WORKER_PROFILES,
  type WorkerKind,
  type WorkerProfile,
} from "./agent-catalog.js";
export { WORKER_PROFILES, type WorkerKind } from "./agent-catalog.js";

// 起動依頼に受け付けるのは登録済みの種類名だけ。内部のアダプター名を依頼元に選ばせない。
export type RunnerKind = {
  [K in AgentKind]: (typeof AGENT_CATALOG)[K] extends { runner: WorkerKind } ? K : never;
}[AgentKind];
export const DEFAULT_RUNNER_KIND = "codex" satisfies RunnerKind;
export function isRunnerKind(kind: string): kind is RunnerKind {
  if (!Object.hasOwn(AGENT_CATALOG, kind)) return false;
  const entry = AGENT_CATALOG[kind as AgentKind];
  return "runner" in entry && isWorkerKind(entry.runner);
}
export const RUNNER_KINDS = AGENT_KINDS.filter(isRunnerKind);

export function runnerAdapterKind(kind: RunnerKind): WorkerKind {
  return AGENT_CATALOG[kind].runner;
}

export function isWorkerKind(kind: string): kind is WorkerKind {
  return Object.hasOwn(WORKER_PROFILES, kind);
}

export function workerProfile(kind: string): WorkerProfile | null {
  return isWorkerKind(kind) ? WORKER_PROFILES[kind] : null;
}

export function organizerTokenMode(kind?: string | null) {
  return kind ? workerProfile(kind)?.organizerToken : undefined;
}

export function organizerUnavailable(kind: string, hostId: string | null) {
  const mode = organizerTokenMode(kind);
  if (!mode) return "この担当は記憶の整理に対応していません";
  if (mode !== "redeem" && !hostId) return "記憶の整理を実行するホストがありません";
  return null;
}

export function resolveAdapterKind(fallback: string, agent?: string, start?: string): string {
  if (agent === "claude") return start === "container" ? "claude-cloud" : "claude-local";
  return agent || fallback;
}

/** 候補には操作の選択に必要な情報だけを載せ、接続先や設定全体は渡さない */
export function workerOperations(kind: string, config: Record<string, unknown>) {
  const profile = workerProfile(kind);
  if (!profile) return null;
  const { send, reuse, interrupt, approval, publish, model } = profile;
  const source = model === "api" ? (config.base_url ? "config" : "work_kind") : model;
  return {
    adapter: kind,
    send,
    reuse,
    interrupt,
    approval,
    publish,
    model_source: source,
    ...(source === "config" && typeof config.model === "string" ? { model: config.model } : {}),
  };
}
