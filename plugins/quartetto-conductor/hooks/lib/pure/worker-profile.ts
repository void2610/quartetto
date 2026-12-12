// 台とエージェントのラベルは配置条件、ここは操作を実装するアダプターの契約
import type { AgentKind } from "./agents-hosts.js";

export type WorkerKind =
  | Exclude<AgentKind, "conductor" | "claude">
  | "claude-local"
  | "claude-cloud";

interface WorkerProfile {
  recovery: "passive" | "thread";
  session: "claude" | "muse" | "cli";
  hostFolder: boolean;
  model: "work_kind" | "api" | "config" | "none";
  reuse: boolean;
  interrupt: boolean;
  send: "midway" | "after_turn";
  approval: boolean;
  publish: boolean;
}

const claudeSession = {
  recovery: "passive",
  session: "claude",
  hostFolder: false,
  model: "work_kind",
  reuse: true,
  interrupt: true,
  send: "midway",
  approval: false,
  publish: true,
} as const;

const headless = {
  recovery: "passive",
  session: "cli",
  hostFolder: false,
  model: "config",
  reuse: true,
  interrupt: false,
  send: "after_turn",
  approval: false,
  publish: false,
} as const;

export const WORKER_PROFILES: Readonly<Record<WorkerKind, WorkerProfile>> = {
  "claude-local": { ...claudeSession, hostFolder: true },
  "claude-cloud": claudeSession,
  "claude-api": { ...headless, hostFolder: true, model: "api" },
  codex: { ...headless, hostFolder: true },
  antigravity: { ...headless, hostFolder: true },
  muse: {
    recovery: "thread",
    session: "muse",
    hostFolder: false,
    model: "none",
    reuse: false,
    interrupt: true,
    send: "midway",
    approval: true,
    publish: false,
  },
};

export function isWorkerKind(kind: string): kind is WorkerKind {
  return Object.hasOwn(WORKER_PROFILES, kind);
}

export function workerProfile(kind: string): WorkerProfile | null {
  return isWorkerKind(kind) ? WORKER_PROFILES[kind] : null;
}

export function resolveAdapterKind(executor: string, agent?: string, start?: string): string {
  if (agent === "claude") return start === "container" ? "claude-cloud" : "claude-local";
  return agent || executor;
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
