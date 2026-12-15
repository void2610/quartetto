import {
  AGENT_KINDS,
  METERED_KINDS,
  agentPoolId,
  usesApiProvider,
} from "@quartetto/core/pure/agent-catalog";

// 取得の INSERT と同じ SQL 内で判定するため、固定のカタログだけから既定値の式を生成する。
const defaults = METERED_KINDS.map((kind) => `WHEN '${kind}' THEN '${agentPoolId({ kind })}'`).join(
  " ",
);

export function agentPoolSql(alias: "a" | "la") {
  return `COALESCE(${alias}.pool_id, CASE ${alias}.kind ${defaults} END)`;
}

const providerKinds = AGENT_KINDS.filter(usesApiProvider)
  .map((kind) => `'${kind}'`)
  .join(",");

export function usesProviderSql(column: "kind" | "agent_kind") {
  return providerKinds ? `${column} IN (${providerKinds})` : "0";
}
