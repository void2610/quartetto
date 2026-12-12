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
  /** api_key_file は鍵のありか。base_url は提供元の接続先 (ある行では model 必須)、auth_env は鍵の環境変数 */
  "claude-api": {
    api_key_file: "string",
    ...CLI_CONFIG,
    base_url: "string?",
    auth_env: API_AUTH_ENVS,
  },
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

/** base_url の形。http(s) の URL でなければ、その鍵の名前を問題として返す */
function baseUrlProblems(config: Record<string, unknown>): string[] {
  const value = config.base_url;
  if (value === undefined) return [];
  if (typeof value !== "string" || !value) return ["base_url"];
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? [] : ["base_url"];
  } catch {
    return ["base_url"];
  }
}

/** 台の config の欠けを鍵の名前で返す */
export function hostConfigProblems(start: HostStart, config: Record<string, unknown>): string[] {
  return configProblems(HOST_CONFIG_KEYS[start], config);
}

/** エージェントの config の欠けを鍵の名前で返す */
export function agentConfigProblems(kind: AgentKind, config: Record<string, unknown>): string[] {
  const problems = configProblems(AGENT_CONFIG_KEYS[kind], config);
  if (kind !== "claude-api") return problems;
  for (const problem of baseUrlProblems(config)) {
    if (!problems.includes(problem)) problems.push(problem);
  }
  // 提供元の行では、work_kind の別名 (sonnet など) が提供元に通らないので model を必須にする
  const baseUrl = config.base_url;
  const model = config.model;
  if (
    typeof baseUrl === "string" &&
    baseUrl.length > 0 &&
    !(typeof model === "string" && model.length > 0) &&
    !problems.includes("model")
  ) {
    problems.push("model");
  }
  return problems;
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
