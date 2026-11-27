// 実行先アダプターの登録 (EX-07)。新しい実行先はアダプター1ファイルと、
// ここへの登録と、Hub への executor 登録だけで足りる。
import type { ExecutorAdapter } from "@quartetto/core/pure/executor";
import type { Dollar } from "claude-code";
import { createClaudeCloudAdapter } from "./claude-cloud.js";
import { createMuseAdapter } from "./muse.js";

export function createAdapter($: Dollar, kind: string): ExecutorAdapter | null {
  switch (kind) {
    case "claude-cloud":
      return createClaudeCloudAdapter($);
    case "muse":
      return createMuseAdapter($);
    default:
      return null;
  }
}
