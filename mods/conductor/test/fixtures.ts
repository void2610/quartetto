/**
 * テストの実行先とプロジェクトの config。暗黙の既定を外したので、以前の既定と同じ値を
 * 明示して渡す (packages/core/src/pure/executor.ts の EXECUTOR_CONFIG_KEYS・requireBranchPolicy)
 */

/** 以前の既定 (PR を作る・base は main) と同じブランチの方針 */
export const BRANCH_POLICY = { mode: "pr", base: "main" } as const;

/** プロジェクトの config の必須の鍵 */
export const PROJECT_CONFIG = {
  branch_policy: BRANCH_POLICY,
  default_requires: [] as string[],
};

/** kind ごとの executor の config の必須の鍵 (以前の既定と同じ値) */
export const EXECUTOR_CONFIG = {
  "claude-local": {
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
