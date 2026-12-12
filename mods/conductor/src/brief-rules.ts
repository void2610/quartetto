// プロジェクトごとの決まり (軽い確かめを含む) を指示書に載せる段
// (docs/design/worker-lifecycle.md 3節)。中身は Hub のプロジェクトの行の
// config.brief_rules (文の並び) が持ち、コードには具体のプロジェクト名も
// 決まりの文も書かない。鍵は brief_rules の1つだけで、読むのはこの段だけである。
import type { LeaseWithContext } from "@quartetto/core/pure/executor";

/** プロジェクトの行の config.brief_rules (文の並び)。無ければ空 */
export function briefRulesOf(project: LeaseWithContext["project"]): string[] {
  const rules = (project.config as { brief_rules?: unknown } | null)?.brief_rules;
  if (!Array.isArray(rules)) return [];
  return rules
    .filter((r): r is string => typeof r === "string" && r.trim() !== "")
    .map((r) => r.trim());
}

/** 指示書の末尾に載せる「プロジェクトの決まり」の節。決まりが無ければ null (何も足さない) */
export function briefRulesBrief(project: LeaseWithContext["project"]): string | null {
  const rules = briefRulesOf(project);
  if (rules.length === 0) return null;
  return ["# プロジェクトの決まり", ...rules.map((rule) => `- ${rule}`)].join("\n");
}
