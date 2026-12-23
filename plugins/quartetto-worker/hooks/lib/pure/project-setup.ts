// Console と MCP から変えるプロジェクトの設定
export interface BranchPolicyInput {
  mode: "pr" | "direct";
  base: string;
}

/** ほかのプロジェクトにも同じ規則を入れる・直す。from があれば置き換え、無ければ末尾に足す */
export interface SharedRule {
  from: string | null;
  to: string;
  projects: string[];
}

export interface ProjectSettingsInput {
  id: string;
  /** 読んだときの updated_at。その後に変わっていれば保存しない */
  expected_updated_at: string;
  display_name: string | null;
  emoji: string | null;
  branch_policy: BranchPolicyInput;
  /** マシンに必要なもの (tool:unity など) */
  default_requires: string[];
  /** Worker への規則。指示書の末尾に、この順で載る */
  brief_rules: string[];
  shared_rules: SharedRule[];
}

export interface ProjectCreateInput {
  repo: string;
  display_name: string | null;
  emoji: string | null;
  branch_policy: BranchPolicyInput;
  default_requires: string[];
  /** 規則を写す元のプロジェクト */
  rules_from: string | null;
}

export interface ProjectConsole {
  /** skipped は、同時に変更されていて規則を入れられなかったプロジェクト */
  updateProject(input: ProjectSettingsInput): Promise<{ ok: boolean; skipped: string[] }>;
  createProject(input: ProjectCreateInput): Promise<{ id: string }>;
  archiveProject(input: { id: string; archived: boolean }): Promise<{ ok: boolean }>;
}

/** プロジェクトの config から Worker への規則を読む */
export function briefRules(config: Record<string, unknown> | null | undefined): string[] {
  const rules = config?.brief_rules;
  if (!Array.isArray(rules)) return [];
  return rules.filter((r): r is string => typeof r === "string" && r.trim() !== "");
}

/** マシンに必要なもの (tool:unity など) を config から読む */
export function requiredLabels(config: Record<string, unknown> | null | undefined): string[] {
  const labels = config?.default_requires;
  return Array.isArray(labels) ? labels.filter((x): x is string => typeof x === "string") : [];
}

/** ほかのプロジェクトの規則に、共通の規則の変更を反映する */
export function applySharedRules(rules: string[], changes: Pick<SharedRule, "from" | "to">[]) {
  const next = [...rules];
  for (const { from, to } of changes) {
    const at = from === null ? -1 : next.indexOf(from);
    if (at < 0) next.push(to);
    else next[at] = to;
  }
  // 置き換えた後が既にある規則と同じなら、1 つにまとめる
  return next.filter((rule, i) => next.indexOf(rule) === i);
}
