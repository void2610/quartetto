// エージェントと台 (docs/design/agents-hosts.md)。外部依存なし (MR-02)
import { satisfies, satisfiesAll } from "./labels.js";

/** エージェントの働き方。アダプターはこの種類ごとに 1 つ */
export const AGENT_KINDS = [
  "conductor",
  "claude",
  "claude-api",
  "muse",
  "antigravity",
  "codex",
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** 台の起こし方。relay は中継の ssh でコマンドを走らせ、container は作業ごとに入れ物を作る */
export const HOST_STARTS = ["relay", "container"] as const;
export type HostStart = (typeof HOST_STARTS)[number];

/** 使用量の上限で止まったとき、枠が戻るのを待たずに同じ台で続きを渡すエージェント (人間の決まり) */
const LIMIT_HANDOFF: Partial<Record<AgentKind, AgentKind>> = { antigravity: "muse" };

/** 上限で止まったエージェントの続きを渡す先。決まりが無ければ null で、枠が戻るのを待つ */
export function limitHandoffOf(kind: string): AgentKind | null {
  return LIMIT_HANDOFF[kind as AgentKind] ?? null;
}

/** "string?" は省略できる文字列。配列は省略できる取りうる値 */
type ConfigKey = "string" | "string|null" | "string?" | readonly string[];

const HOST_CONFIG_KEYS: Record<HostStart, Record<string, ConfigKey>> = {
  relay: { ssh_host: "string", platform: "string", repo_root: "string" },
  container: { environment_id: "string" },
};

export const API_AUTH_ENVS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
const CLI_CONFIG = { cli_path: "string", model: "string|null" } as const;

const AGENT_CONFIG_KEYS: Record<AgentKind, Record<string, ConfigKey>> = {
  /** relay_host は Conductor がいま動いている台。起こし直しで変わる */
  conductor: { relay_host: "string" },
  claude: {},
  /** 提供元の違いは providers の行が持つ。エージェントに残るのは CLI のありかだけ */
  "claude-api": { cli_path: "string" },
  /** control_host は Muse を操作するブラウザが動く台 */
  muse: { control_host: "string" },
  /** model は null なら CLI の既定のモデル */
  antigravity: CLI_CONFIG,
  codex: CLI_CONFIG,
};

/** アダプターが読む設定の持ち主は登録時の定義で決まる */
export function isAgentConfigKey(kind: string, key: string): boolean {
  return (
    Object.hasOwn(AGENT_CONFIG_KEYS, kind) &&
    Object.hasOwn(AGENT_CONFIG_KEYS[kind as AgentKind], key)
  );
}

function configProblems(
  keys: Record<string, ConfigKey>,
  config: Record<string, unknown>,
): string[] {
  return Object.entries(keys).flatMap(([key, type]) => {
    const value = config[key];
    if (type === "string?" && value === undefined) return [];
    if (Array.isArray(type)) {
      return value === undefined || (typeof value === "string" && type.includes(value))
        ? []
        : [key];
    }
    if (typeof value === "string" && value.length > 0) return [];
    if (type === "string|null" && value === null) return [];
    return [key];
  });
}

/** 鍵を渡す環境変数。提供先 (providers) の行が選ぶ */
export const PROVIDER_AUTH_ENVS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
export type ProviderAuthEnv = (typeof PROVIDER_AUTH_ENVS)[number];

/** API 提供先の行の形。base_url があれば model が要る (work_kind の別名は提供元に通らない) */
export interface ProviderShape {
  base_url: string | null;
  auth_env: string;
  api_key_file: string;
  model: string | null;
}

/** 提供先の行の欠けを鍵の名前で返す */
export function providerConfigProblems(provider: ProviderShape): string[] {
  const problems: string[] = [];
  if (!provider.api_key_file) problems.push("api_key_file");
  if (!(PROVIDER_AUTH_ENVS as readonly string[]).includes(provider.auth_env)) {
    problems.push("auth_env");
  }
  if (provider.base_url !== null) {
    let ok = false;
    try {
      const url = new URL(provider.base_url);
      ok = url.protocol === "https:" || url.protocol === "http:";
    } catch {
      ok = false;
    }
    if (!ok) problems.push("base_url");
    if (!provider.model) problems.push("model");
  }
  return problems;
}

/**
 * 提供先の鍵を台が出すラベル。claude-sdk-chat の設定の鍵は key:anthropic-api、
 * 鍵の置き場のファイルは key:<ファイル名> (台の報告と同じ規則)
 */
export function providerKeyLabel(apiKeyFile: string): string {
  if (apiKeyFile.includes("claude-sdk-chat")) return "key:anthropic-api";
  const name = apiKeyFile.replace(/\/+$/, "").split("/").pop() ?? "";
  return `key:${name}`;
}

/** 台の config の欠けを鍵の名前で返す */
export function hostConfigProblems(start: HostStart, config: Record<string, unknown>): string[] {
  return configProblems(HOST_CONFIG_KEYS[start], config);
}

/** エージェントの config の欠けを鍵の名前で返す */
export function agentConfigProblems(kind: AgentKind, config: Record<string, unknown>): string[] {
  return configProblems(AGENT_CONFIG_KEYS[kind], config);
}

/** エージェントがその台で動けるか。組ごとの行は持たず、台に要るものを台が出すものと突き合わせる */
export function agentFitsHost(agent: { needs: string[] }, host: { labels: string[] }): boolean {
  return satisfiesAll(host.labels, agent.needs);
}

/** その台に足りないもの。組めるかの突き合わせ (agentFitsHost) と同じ照合で出す */
export function agentMissingLabels(
  agent: { needs: string[] },
  host: { labels: string[] },
): string[] {
  return agent.needs.filter((need) => !host.labels.some((label) => satisfies(label, need)));
}

/** Worker が出すもの。作業の条件 (requires) は、エージェントができることと台が出すものの両方に照らす */
export function workerLabels(
  agent: { abilities: string[] },
  host: { labels: string[] } | null,
): string[] {
  return [...new Set([...agent.abilities, ...(host?.labels ?? [])])];
}

/** 台の config から中継名を引く (ssh://ユーザー@ホスト:ポート の形も解く) */
function relayNameOf(config: Record<string, unknown> | undefined): string | null {
  const ssh = config?.ssh_host;
  if (typeof ssh !== "string" || !ssh) return null;
  const host = ssh
    .replace(/^ssh:\/\//, "")
    .replace(/^[^@/]*@/, "")
    .replace(/[:/].*$/, "");
  return host || null;
}

/**
 * エージェントが組める台の id を、台の並びのまま返す。
 * Conductor は config.relay_host の台でだけ動くので、その台だけを返す
 * (relay_host は中継名なので、台の id と config.ssh_host のどちらに合ってもよい)。
 * それ以外は needs ⊆ labels の計算 (agentFitsHost) だけで決める。
 */
export function agentFitHostIds(
  agent: { kind: string; needs: string[]; config?: Record<string, unknown> },
  hosts: readonly { id: string; labels: string[]; config?: Record<string, unknown> }[],
): string[] {
  if (agent.kind === "conductor") {
    const relayHost = agent.config?.relay_host;
    if (typeof relayHost !== "string" || !relayHost) return [];
    return hosts
      .filter((h) => h.id === relayHost || relayNameOf(h.config) === relayHost)
      .map((h) => h.id);
  }
  return hosts.filter((h) => agentFitsHost(agent, h)).map((h) => h.id);
}
