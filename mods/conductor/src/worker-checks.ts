// プロジェクトごとの軽い確かめを指示書に載せる段 (docs/design/worker-lifecycle.md 3節)。
// 中身は Hub のプロジェクトの行が持ち、コードには具体のプロジェクト名も確かめの文も書かない。
// プロジェクトの行で文の並びを置ける場所は config (qt_project_put で書ける唯一の自由な JSON)。
// data.worker_checks の形で置かれた行も読めるよう、config.data と行の data も見る。
import type { LeaseWithContext } from "@quartetto/core/pure/executor";

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Obj)
    : null;
}

function checksIn(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const checks = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return checks.length > 0 ? checks.map((v) => v.trim()) : null;
}

/**
 * プロジェクトの行の worker_checks (文の並び)。無ければ空。
 * 置き場所は config.worker_checks が正で、config.data.worker_checks と
 * 行の data.worker_checks も同じものとして読む (先に見つかった並びを使う)
 */
export function workerChecksOf(project: LeaseWithContext["project"]): string[] {
  const config = asObj(project.config);
  const candidates = [
    config?.worker_checks,
    asObj(config?.data)?.worker_checks,
    asObj((project as Obj).data)?.worker_checks,
  ];
  for (const candidate of candidates) {
    const checks = checksIn(candidate);
    if (checks) return checks;
  }
  return [];
}

/** 指示書の末尾に載せる「コミットの前に行う確かめ」の節。確かめが無ければ null (何も足さない) */
export function workerChecksBrief(project: LeaseWithContext["project"]): string | null {
  const checks = workerChecksOf(project);
  if (checks.length === 0) return null;
  return ["# コミットの前に行う確かめ", ...checks.map((check) => `- ${check}`)].join("\n");
}
