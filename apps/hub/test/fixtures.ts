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
