import { type GuardId, SYNC_RULES, type SyncRuleId } from "@quartetto/core/pure/guard-rules";
// ガード (7.2)。人間の手を要する判定は置かず、機械で決まる規律だけを止める (例外時の拒否は register.ts の .catch)
import {
  ALLOW,
  type GuardContext,
  type GuardDecision,
  type ToolCallLike,
} from "./guard-context.js";
import { checkG15, checkG17, checkG18, checkG20 } from "./guard-delegation.js";
import { checkG10, checkG12, checkG16, checkG19 } from "./guard-environment.js";
import { checkG06, checkG08, checkG09, checkG11 } from "./guard-git.js";

export {
  type GuardContext,
  type GuardDecision,
  type ToolCallLike,
  commandWords,
  splitCommandSegments,
} from "./guard-context.js";
export * from "./guard-git.js";
export * from "./guard-environment.js";
export * from "./guard-delegation.js";

// --- G-01: tool.list から取り除く ---
export const G01_REMOVED_TOOLS = [
  "mcp__claude-code-remote__request_computer_folder",
  // G-13 (FIX-22, R-31): PR は webhook で受けるため購読は取り除く
  "mcp__claude-code-remote__subscribe_pr_activity",
];

export function applyG01(tools: string[]): string[] {
  return tools.filter((t) => !G01_REMOVED_TOOLS.includes(t));
}

type Guard = (call: ToolCallLike, ctx: GuardContext) => GuardDecision | null;

// 一度に複数の条件に当てはまるとき、先に解消すべき理由を一つだけ返す
const checks: Record<SyncRuleId, Guard> = {
  "G-12": checkG12,
  "G-08": checkG08,
  "G-10": checkG10,
  "G-06": checkG06,
  "G-09": checkG09,
  "G-15": checkG15,
  "G-16": checkG16,
  "G-17": checkG17,
  "G-18": checkG18,
  "G-19": checkG19,
  "G-20": checkG20,
};

export function checkToolCallSync(
  call: ToolCallLike,
  ctx: GuardContext,
  denied?: (rule: GuardId) => void,
): GuardDecision {
  for (const rule of SYNC_RULES) {
    const decision = checks[rule](call, ctx);
    if (decision && decision.action !== "allow") {
      denied?.(rule);
      return decision;
    }
  }
  return ALLOW;
}

/** 拒否する操作のために CI を起動しない */
export async function checkToolCall(
  call: ToolCallLike,
  ctx: GuardContext,
  denied?: (rule: GuardId) => void,
): Promise<GuardDecision> {
  const decision = checkToolCallSync(call, ctx, denied);
  if (decision.action !== "allow") return decision;
  const verify = await checkG11(call, ctx);
  if (verify && verify.action !== "allow") denied?.("G-11");
  return verify ?? ALLOW;
}
