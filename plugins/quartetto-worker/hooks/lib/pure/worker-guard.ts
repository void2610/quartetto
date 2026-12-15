import { agentPoolId } from "./agent-catalog.js";
import { CLAUDE_USAGE_POOL_ID } from "./usage.js";

export interface PoolAssignment {
  kind?: string;
  pool_id?: string | null;
  agent_pool_id?: string | null;
}

// 提供先と実行エージェントは同時に別々の契約を消費しうる。
export function sharesConductorPool(candidate: PoolAssignment) {
  const own =
    candidate.agent_pool_id === undefined ? agentPoolId(candidate) : candidate.agent_pool_id;
  return own === CLAUDE_USAGE_POOL_ID || candidate.pool_id === CLAUDE_USAGE_POOL_ID;
}

/** 受け入れ条件のうち、ブランチ名や PR の出し方を書いた行。QT-BRANCH・QT-PR と二重に決めると食い違う。
 *  「テスト」で始まる行は、テストの中身を書いた行であって出し方の指示ではないので対象から外す */
export function acceptanceBranchLines(acceptance: readonly string[]): string[] {
  const pattern =
    /work\/tsk_|QT-BRANCH|QT-PR|PR\s*を\s*(出|作|開|立)|ブランチで\s*PR|下書きの\s*PR|PR\s*に(する|して|まとめ)/;
  return acceptance.filter((line) => !line.trimStart().startsWith("テスト") && pattern.test(line));
}

export function workerBriefRefusal(acceptance: readonly string[]) {
  const lines = acceptanceBranchLines(acceptance);
  return lines.length
    ? `受け入れ条件にブランチや PR の出し方の行があります（${lines.join(" / ")}）。ブランチと PR の扱いは QT-BRANCH・QT-PR で渡り、direct のプロジェクトでは食い違うので、受け入れ条件から外して呼び直してください`
    : null;
}
