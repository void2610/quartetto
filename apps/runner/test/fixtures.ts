import { isAbsolute } from "node:path";

/**
 * テストのエージェントとプロジェクトの config。暗黙の既定を外したので、以前の既定と同じ値を
 * 明示して渡す (packages/core/src/pure/worker.ts の WORKER_CONFIG_KEYS・requireBranchPolicy)
 */

/** 以前の既定 (PR を作る・base は main) と同じブランチの方針 */
export const BRANCH_POLICY = { mode: "pr", base: "main" } as const;

/** プロジェクトの config の必須の鍵 */
export const PROJECT_CONFIG = {
  branch_policy: BRANCH_POLICY,
  default_requires: [] as string[],
};

/** kind ごとの agent の config の必須の鍵 (以前の既定と同じ値) */
export const AGENT_CONFIG = {
  "claude-local": {
    one_lease_per_project: false,
    ssh_host: "mac-a",
    platform: "darwin",
    repo_root: "~/Documents/GitHub",
  },
  "claude-cli": {
    one_lease_per_project: false,
    ssh_host: "mac-a",
    platform: "darwin",
    repo_root: "~/Documents/GitHub",
  },
  "claude-cloud": { one_lease_per_project: false, environment_id: "env_test" },
  muse: {
    one_lease_per_project: false,
    ssh_host: "mac-a",
    repo_root: "~/Documents/GitHub",
    mac_access: null,
  },
  codex: {
    one_lease_per_project: false,
    ssh_host: "mac-a",
    repo_root: "~/Documents/GitHub",
    cli_path: "codex",
    model: null,
  },
  antigravity: {
    one_lease_per_project: false,
    ssh_host: "mac-a",
    repo_root: "~/Documents/GitHub",
    cli_path: "agy",
    model: null,
  },
  "claude-api": {
    one_lease_per_project: true,
    ssh_host: "mac-a",
    platform: "darwin",
    repo_root: "~/Documents/GitHub",
    cli_path: "~/.local/libexec/claude-code/claude",
    api_key_file: "~/.config/claude-sdk-chat/config.json",
    model: null,
  },
} as const satisfies Record<string, Record<string, unknown>>;

/** Worker を付けるテストのタスクが結びつく、人間の Console の発言 (human-origin の関門) */
export const ASKED_MESSAGE_ID = "con_0123456789abcdef";

interface FakeResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  text: string;
}

/** 偽の Hub を、タスクが人間の発言に結びつき、その発言が Hub にある形に包む */
export function askedByHuman<F extends (url: string, init?: never) => Promise<unknown>>(
  fetch: F,
): F {
  return (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    const path = url.split("?")[0] ?? url;
    if (method === "GET" && path.endsWith(`/v1/console/messages/${ASKED_MESSAGE_ID}`)) {
      return { ok: true, status: 200, headers: {}, text: JSON.stringify({ id: ASKED_MESSAGE_ID }) };
    }
    const res = (await fetch(url, init as never)) as FakeResponse;
    if (method !== "GET" || !/\/v1\/tasks\/tsk_[0-9a-z]+$/.test(path)) return res;
    const body = res.ok ? (JSON.parse(res.text) as Record<string, unknown>) : {};
    const notes = `${typeof body.notes === "string" ? body.notes : ""} 人間の言葉（${ASKED_MESSAGE_ID}）`;
    return { ok: true, status: 200, headers: {}, text: JSON.stringify({ ...body, notes }) };
  }) as unknown as F;
}

/** 偽 Hub 用: Worker の仕様から、エージェント・台・提供先の行の返事を作る */
export function resourceBody(
  url: string,
  worker: { id: string; kind: string; capabilities?: string[]; config?: Record<string, unknown> },
): Record<string, unknown> | null {
  const config = worker.config ?? {};
  const pick = (keys: string[]) =>
    Object.fromEntries(keys.filter((k) => k in config).map((k) => [k, config[k]]));
  if (url.includes("/v1/agents/")) {
    const kind =
      worker.kind === "claude-local" || worker.kind === "claude-cloud" ? "claude" : worker.kind;
    return {
      id: worker.id,
      kind,
      name: worker.id,
      abilities: worker.capabilities ?? [],
      config: {
        ...pick(["cli_path", "model"]),
        ...(kind === "muse" ? { control_host: "mac-a" } : {}),
      },
    };
  }
  if (url.includes("/v1/hosts/")) {
    return {
      id: url.split("/v1/hosts/")[1]?.split(/[/?]/)[0] ?? "mac-a",
      name: "mac-a",
      start: worker.kind === "claude-cloud" ? "container" : "relay",
      access_policy: (config.mac_access as string | null | undefined) ?? null,
      labels: [],
      config: pick(["ssh_host", "platform", "repo_root", "environment_id"]),
    };
  }
  if (url.includes("/v1/providers/")) {
    return {
      id: url.split("/v1/providers/")[1]?.split(/[/?]/)[0] ?? "anthropic",
      name: "Anthropic",
      base_url: (config.base_url as string | undefined) ?? null,
      auth_env: (config.auth_env as string | undefined) ?? "ANTHROPIC_API_KEY",
      api_key_file: config.api_key_file,
      model: (config.model as string | null | undefined) ?? null,
    };
  }
  return null;
}

// 実際の CLI は一時ディレクトリの代役を絶対パスで指定する。NixOS などで
// mkdir や python3 が /usr/bin にないときも、親の認証設定は渡さず道具だけ探せるようにする。
export const CLI_TEST_PATH = [
  "/usr/bin",
  "/bin",
  ...(process.env.PATH ?? "").split(":").filter(isAbsolute),
].join(":");
