import type { AgentAdapter } from "@quartetto/core/pure/worker";
import { type WorkerKind, isWorkerKind } from "@quartetto/core/pure/worker-profile";
import type { Caps } from "../caps.js";
import { createAntigravityAdapter } from "./antigravity.js";
import { createClaudeApiAdapter } from "./claude-api.js";
import { createClaudeCloudAdapter } from "./claude-cloud.js";
import { createClaudeLocalAdapter } from "./claude-local.js";
import { createCodexAdapter } from "./codex.js";
import { createMuseAdapter } from "./muse.js";

const factories: Record<WorkerKind, (caps: Caps) => AgentAdapter> = {
  "claude-cloud": createClaudeCloudAdapter,
  "claude-local": createClaudeLocalAdapter,
  "claude-api": createClaudeApiAdapter,
  muse: createMuseAdapter,
  codex: createCodexAdapter,
  antigravity: createAntigravityAdapter,
};

export function createAdapter(caps: Caps, kind: string): AgentAdapter | null {
  return isWorkerKind(kind) ? factories[kind](caps) : null;
}
