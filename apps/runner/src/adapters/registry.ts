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
import { readAgyUsage } from "./antigravity-usage.js";
import { createAntigravityAdapter } from "./antigravity.js";
import { createClaudeApiAdapter } from "./claude-api.js";
import { createClaudeCliAdapter } from "./claude-cli.js";
import { readClaudeUsage } from "./claude-usage.js";
import { archiveCodexThread } from "./codex-thread.js";
import { readCodexUsage } from "./codex-usage.js";
import { createCodexAdapter } from "./codex.js";
import { readMuseUsage } from "./muse-usage.js";
import { archiveMuseThread, createMuseAdapter, museThreadControl } from "./muse.js";
import type { UsageReader } from "./usage-common.js";

export interface ThreadControl {
  host: string;
  lookup(lease: LeaseWithContext, reconnect?: boolean): Promise<unknown>;
  /** attempted は、停止を押したか、押そうとして停止ボタンが無かった記録があるか */
  stopped(status: ExecStatus, attempted: boolean): boolean;
}
type Factory = (caps: Caps) => AgentAdapter | null;
type AdapterStep = Omit<LifecycleStep, "appliesTo">;
type Registration<K extends WorkerKind> = {
  steps?: readonly AdapterStep[];
  create: Factory;
} & (K extends ThreadKind
  ? { control: (caps: Caps) => ThreadControl | null }
  : { control?: never }) &
  (K extends MeteredAdapter ? { measure: UsageReader } : { measure?: never });

const adapters: { [K in WorkerKind]: Registration<K> } = {
  "claude-cli": { create: createClaudeCliAdapter },
  // 旧形式の読み取りはcoreに残し、動作するアダプターは登録しない。
  "claude-cloud": { create: () => null },
  "claude-local": { create: () => null, measure: readClaudeUsage },
  "claude-api": { create: createClaudeApiAdapter },
  muse: {
    create: createMuseAdapter,
    measure: readMuseUsage,
    control: museThreadControl,
    steps: [
      { name: "muse-thread", cleanup: archiveMuseThread },
      {
        name: "muse-unity",
        cleanup: (caps, lease, _reason, env) => closeMuseUnity(caps, lease, env),
      },
    ],
  },
  codex: {
    create: createCodexAdapter,
    measure: readCodexUsage,
    steps: [{ name: "codex-thread", cleanup: archiveCodexThread }],
  },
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

export function threadControl(caps: Caps, kind: WorkerKind) {
  return adapters[kind].control?.(caps) ?? null;
}

export function usageReader(kind: MeteredKind): UsageReader {
  // 同じ契約に対する計測は一つのアダプターにまとめる。
  return adapters[AGENT_CATALOG[kind].usage.measuredBy].measure;
}
