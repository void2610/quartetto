// 実行先アダプターの登録 (EX-07)。新しい実行先はアダプター1ファイルと、
// ここへの登録と、Hub への executor 登録だけで足りる。
import type { ExecutorAdapter } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { createClaudeCloudAdapter } from "./claude-cloud.js";
import { createClaudeLocalAdapter } from "./claude-local.js";
import { createMuseAdapter } from "./muse.js";

export function createAdapter(caps: Caps, kind: string): ExecutorAdapter | null {
  switch (kind) {
    case "claude-cloud":
      return createClaudeCloudAdapter(caps);
    case "claude-local":
      return createClaudeLocalAdapter(caps);
    case "muse":
      return createMuseAdapter(caps);
    default:
      return null;
  }
}
