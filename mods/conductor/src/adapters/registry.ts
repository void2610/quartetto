import {
  AGENT_CATALOG,
  type MeteredAdapter,
  type MeteredKind,
  type ThreadKind,
} from "@quartetto/core/pure/agent-catalog";
import {
  type AgentAdapter,
  type ExecStatus,
  type LeaseWithContext,
  adapterKindOf,
} from "@quartetto/core/pure/worker";
import { type WorkerKind, isWorkerKind } from "@quartetto/core/pure/worker-profile";
import type { Caps } from "../caps.js";
import type { LifecycleStep } from "../lifecycle.js";
import { closeMuseUnity } from "../muse-unity.js";
import { archiveLeaseSession } from "../session-archive.js";
import type { RecoveryPolicy } from "../worker-recovery.js";
import { readAgyUsage } from "./antigravity-usage.js";
import { createAntigravityAdapter } from "./antigravity.js";
import { createClaudeApiAdapter } from "./claude-api.js";
import { createClaudeCliAdapter } from "./claude-cli.js";
import { createClaudeCloudAdapter } from "./claude-cloud.js";
import { createClaudeLocalAdapter } from "./claude-local.js";
import { readClaudeUsage } from "./claude-usage.js";
import { readCodexUsage } from "./codex-usage.js";
import { createCodexAdapter } from "./codex.js";
import { museRecovery } from "./muse-recovery.js";
import { readMuseUsage } from "./muse-usage.js";
import { archiveMuseThread, createMuseAdapter, museThreadControl } from "./muse.js";
import type { UsageReader } from "./usage-common.js";

export interface ThreadControl {
  host: string;
  lookup(lease: LeaseWithContext): Promise<unknown>;
  stopped(status: ExecStatus): boolean;
}
type Factory = (caps: Caps) => AgentAdapter;
type AdapterStep = Omit<LifecycleStep, "appliesTo">;
type Registration<K extends WorkerKind> = {
  steps?: readonly AdapterStep[];
  create: Factory;
  recovery?: RecoveryPolicy;
} & (K extends ThreadKind
  ? { control: (caps: Caps) => ThreadControl | null }
  : { control?: never }) &
  (K extends MeteredAdapter ? { measure: UsageReader } : { measure?: never });

// 人が直接開いた会話を対象にしないよう、作業の終了時に同じセッションだけを閉じる
const archiveSession: AdapterStep = { name: "claude-session", cleanup: archiveLeaseSession };

const adapters: { [K in WorkerKind]: Registration<K> } = {
  "claude-cli": { create: createClaudeCliAdapter },
  "claude-cloud": { create: createClaudeCloudAdapter, steps: [archiveSession] },
  "claude-local": {
    create: createClaudeLocalAdapter,
    measure: readClaudeUsage,
    steps: [archiveSession],
  },
  "claude-api": { create: createClaudeApiAdapter },
  muse: {
    create: createMuseAdapter,
    measure: readMuseUsage,
    control: museThreadControl,
    recovery: museRecovery,
    steps: [
      { name: "muse-thread", cleanup: archiveMuseThread },
      {
        name: "muse-unity",
        cleanup: (caps, lease, _reason, env) => closeMuseUnity(caps, lease, env),
      },
    ],
  },
  codex: { create: createCodexAdapter, measure: readCodexUsage },
  antigravity: { create: createAntigravityAdapter, measure: readAgyUsage },
};

export function adapterSteps(): LifecycleStep[] {
  // 同じ後処理を複数の起動方式が使っても、実行順に一度だけ載せる
  const owners = new Map<AdapterStep, Set<string>>();
  for (const [kind, registration] of Object.entries(adapters)) {
    for (const step of registration.steps ?? []) {
      const kinds = owners.get(step) ?? new Set<string>();
      kinds.add(kind);
      owners.set(step, kinds);
    }
  }
  return [...owners].map(([step, kinds]) => ({
    ...step,
    appliesTo: (lease) => kinds.has(adapterKindOf(lease)),
  }));
}

export function createAdapter(caps: Caps, kind: string): AgentAdapter | null {
  return isWorkerKind(kind) ? adapters[kind].create(caps) : null;
}

export function recoveryPolicy(kind: string) {
  return isWorkerKind(kind) ? adapters[kind].recovery : undefined;
}

export function threadControl(caps: Caps, kind: WorkerKind) {
  return adapters[kind].control?.(caps) ?? null;
}

export function usageReader(kind: MeteredKind): UsageReader {
  // ローカルとクラウドが共有する Claude の契約は Conductor 側で一度だけ測る。
  return adapters[AGENT_CATALOG[kind].usage.measuredBy].measure;
}
