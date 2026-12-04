// テストの登録の本体。Hub は動きを変える値を補わないので、すべての項目を明示する
export const PROJECT_CONFIG = {
  branch_policy: { mode: "pr", base: "main" },
  default_requires: [] as string[],
};

export function projectBody(
  name: string,
  repo: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { name, repo, config: PROJECT_CONFIG, status: "active", ...extra };
}

export const EXECUTOR_CONFIG: Record<string, Record<string, unknown>> = {
  "claude-cloud": { environment_id: "env_test", one_lease_per_project: false },
  "claude-local": {
    ssh_host: "mac01",
    platform: "darwin",
    repo_root: "~/Documents/GitHub",
    one_lease_per_project: false,
  },
  muse: {
    ssh_host: "mac01",
    repo_root: "~/Documents/GitHub",
    mac_access: null,
    one_lease_per_project: false,
  },
};

export function executorBody(
  kind: string,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const { config, ...rest } = extra;
  return {
    kind,
    name,
    pool_id: null,
    capabilities: [],
    max_concurrency: null,
    enabled: true,
    sort_order: 100,
    ...rest,
    config: { ...EXECUTOR_CONFIG[kind], ...(config as Record<string, unknown> | undefined) },
  };
}
