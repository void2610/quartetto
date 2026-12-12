// 台とエージェントのラベルは配置条件、ここは操作を実装するアダプターの契約
import { WORKER_PROFILES, type WorkerKind, type WorkerProfile } from "./agent-catalog.js";
export { WORKER_PROFILES, type WorkerKind } from "./agent-catalog.js";

export function isWorkerKind(kind: string): kind is WorkerKind {
  return Object.hasOwn(WORKER_PROFILES, kind);
}

export function workerProfile(kind: string): WorkerProfile | null {
  return isWorkerKind(kind) ? WORKER_PROFILES[kind] : null;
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
