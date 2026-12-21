import { type LeaseWithContext, requireBranchPolicy } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import type { Obj } from "./exec-context.js";
import { hubGet } from "./hub-client.js";

/**
 * コミットの前に pre-commit を手で流させる行。repo やタスクを問わず常に入れる。
 * Worker の環境の git が core.hooksPath=/dev/null を差し込むことがあり、その場合
 * repo の .githooks/pre-commit が走らず、整形の誤りが GitHub の検査まで残るため
 */
export const PRE_COMMIT_BRIEF_CONSTRAINT =
  "コミットの前に（git add の後に）、`git config --local --get core.hooksPath` のディレクトリ（無ければ .git/hooks）に pre-commit があれば `sh <そのパス>` で手で流す。通らなければ直してからコミットする。報告の summary に、流したことと結果を 1 行で書く。環境が git のフックを切っていることがあるため";

/** どの指示書にも入る制約 (pre-commit の行) と、呼んだ側が渡した制約。
 *  プロジェクトごとの決まりは段 (brief-rules) が指示書の末尾に載せる */
export function briefConstraintsFor(input: Obj): string[] {
  const fromInput = (input.constraints as string[] | undefined) ?? [];
  return [PRE_COMMIT_BRIEF_CONSTRAINT, ...fromInput];
}

/** 作業ブランチと QT-PR の決め方 (FIX-22, FIX-26)。start と assign で同じにする */
export async function briefBranchFor(
  caps: Caps,
  hubUrl: string,
  project: LeaseWithContext["project"],
  input: Obj,
  taskId: string,
  leaseId: string,
): Promise<{ branch: string; pr: "open" | "none" }> {
  const policy = requireBranchPolicy(project.config, project.id);
  const directBase = policy.mode === "direct" ? policy.base : null;
  const named = typeof input.branch === "string" && input.branch ? input.branch : null;
  // 明示したブランチはそのまま使う (同じ PR を続けるときは 依頼元が名前を指す)
  if (named && named !== directBase) {
    if (!directBase) return { branch: named, pr: "open" };
    return { branch: named, pr: await directBranchPr(caps, hubUrl, taskId, named) };
  }
  if (directBase) {
    // direct + worker_push: "task" で枝を名指ししないときは、作業の枝に push させる
    if (!named && policy.worker_push === "task") return { branch: `work/${taskId}`, pr: "none" };
    return { branch: directBase, pr: "none" };
  }
  const pr = "open" as const;
  // 既定名は、そのタスクの PR がすでに使っているなら lease ごとの名前にする (前の PR の上書きを防ぐ)
  const base = `work/${taskId}`;
  const used = await prBranchesOfTask(caps, hubUrl, taskId);
  const branch = used.has(base) ? `${base}-${leaseId.replace(/^lse_/, "").slice(0, 8)}` : base;
  return { branch, pr };
}

/** direct で base 以外の枝を指したとき、そのタスクの PR が使う枝なら PR の続き、無ければ PR を作らず枝に push させる */
async function directBranchPr(
  caps: Caps,
  hubUrl: string,
  taskId: string | null,
  branch: string,
): Promise<"open" | "none"> {
  if (!taskId) return "none";
  return (await prBranchesOfTask(caps, hubUrl, taskId)).has(branch) ? "open" : "none";
}

/** タスクに結びついた PR の artifact が使っているブランチ名 (取れなければ空) */
async function prBranchesOfTask(caps: Caps, hubUrl: string, taskId: string): Promise<Set<string>> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/artifacts", {
    task_id: taskId,
    kind: "pr",
    limit: "100",
  }).catch(() => ({ items: [] }))) as { items?: { data?: { branch?: unknown } | null }[] };
  const names = new Set<string>();
  for (const a of out.items ?? []) {
    if (typeof a.data?.branch === "string" && a.data.branch) names.add(a.data.branch);
  }
  return names;
}
