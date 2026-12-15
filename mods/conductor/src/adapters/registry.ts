import {
  AGENT_CATALOG,
  type MeteredAdapter,
  type MeteredKind,
  type ThreadKind,
} from "@quartetto/core/pure/agent-catalog";
import type { AgentAdapter, ExecStatus, LeaseWithContext } from "@quartetto/core/pure/worker";
import { type WorkerKind, isWorkerKind } from "@quartetto/core/pure/worker-profile";
import type { Caps } from "../caps.js";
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
import { createMuseAdapter, museThreadControl } from "./muse.js";
import type { UsageReader } from "./usage-common.js";

export interface ThreadControl {
  host: string;
  lookup(lease: LeaseWithContext): Promise<unknown>;
  stopped(status: ExecStatus): boolean;
}
type Factory = (caps: Caps) => AgentAdapter;
type Registration<K extends WorkerKind> = {
  create: Factory;
  recovery?: RecoveryPolicy;
} & (K extends ThreadKind
  ? { control: (caps: Caps) => ThreadControl | null }
  : { control?: never }) &
  (K extends MeteredAdapter ? { measure: UsageReader } : { measure?: never });

const adapters: { [K in WorkerKind]: Registration<K> } = {
  "claude-cli": { create: createClaudeCliAdapter },
  "claude-cloud": { create: createClaudeCloudAdapter },
  "claude-local": { create: createClaudeLocalAdapter, measure: readClaudeUsage },
  "claude-api": { create: createClaudeApiAdapter },
  muse: {
    create: createMuseAdapter,
    measure: readMuseUsage,
    control: museThreadControl,
    recovery: museRecovery,
  },
  codex: { create: createCodexAdapter, measure: readCodexUsage },
  antigravity: { create: createAntigravityAdapter, measure: readAgyUsage },
};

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
