import { type LeaseWithContext, requireBranchPolicy } from "@quartetto/core/pure/worker";
import { isAcceptedReportBranch } from "./adapters/verify.js";
import type { Caps } from "./caps.js";
import { type Obj, fetchLeaseContext } from "./exec-context.js";
import { hubGet, hubPatch, hubPost } from "./hub-client.js";
import { controlRunner, workerLease } from "./runner-client.js";

/** 受け入れ条件のうち、ブランチ名や PR の出し方を書いた行。QT-BRANCH・QT-PR と二重に決めると食い違う。
 *  「テスト」で始まる行は、テストの中身を書いた行であって出し方の指示ではないので対象から外す */
export function acceptanceBranchLines(acceptance: string[]): string[] {
  const pattern =
    /work\/tsk_|QT-BRANCH|QT-PR|PR\s*を\s*(出|作|開|立)|ブランチで\s*PR|下書きの\s*PR|PR\s*に(する|して|まとめ)/;
  return acceptance.filter((line) => !line.trimStart().startsWith("テスト") && pattern.test(line));
}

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
  // 明示したブランチはそのまま使う (同じ PR を続けるときは Conductor が名前を指す)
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

/** 途中でブランチを指示し直したとき、lease の QT-BRANCH (報告の検めの基準) を合わせる */
export async function execSetBranch(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const current = await workerLease(caps.fetch, hubUrl, String(input.lease_id));
  const requestId = current.external_ref?.runner_request_id;
  const ctx = await fetchLeaseContext(
    caps.fetch,
    hubUrl,
    String(input.lease_id),
    typeof requestId === "string" ? requestId : undefined,
    current,
  );
  const policy = requireBranchPolicy(ctx.project.config, ctx.project.id);
  const branch = String(input.branch);
  // direct では QT-PR も合わせる (briefBranchFor と同じ決め方)
  const patch =
    policy.mode === "direct"
      ? {
          brief_branch: branch,
          brief_pr:
            branch === policy.base
              ? "none"
              : await directBranchPr(caps, hubUrl, ctx.lease.task_id ?? null, branch),
        }
      : { brief_branch: branch };
  if (requestId)
    return {
      ...(await controlRunner(caps.fetch, hubUrl, current, { action: "set_branch", ...patch })),
      ...patch,
    };
  const lease = (await hubPatch(caps.fetch, hubUrl, `/v1/leases/${String(input.lease_id)}`, {
    external_ref_patch: patch,
  })) as Obj;
  return { lease, ...patch };
}

/**
 * EX-05 で受け入れた別名の報告ブランチ (`<QT-BRANCH>-…`) を、lease の brief_branch に
 * 取り込む。qt_exec_set_branch と同じ更新を行い、更新したことを lease の出来事に残す。
 * 更新に失敗しても finished は変えず、次の status の読みでまた試す (brief_branch が
 * 古いままでも報告の検めは別名を受け入れるため)。
 */
export async function adoptReportedBranch(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { branch?: string | null } },
): Promise<void> {
  if (status.state !== "finished") return;
  const reported = status.report?.branch;
  const briefBranch =
    typeof ctx.lease.external_ref?.brief_branch === "string"
      ? (ctx.lease.external_ref.brief_branch as string)
      : null;
  if (!reported || !briefBranch || reported === briefBranch) return;
  if (!isAcceptedReportBranch(briefBranch, reported)) return;
  try {
    await execSetBranch(caps, hubUrl, { lease_id: ctx.lease.id, branch: reported });
  } catch {
    return;
  }
  if (ctx.lease.external_ref) ctx.lease.external_ref.brief_branch = reported;
  await hubPost(caps.fetch, hubUrl, "/v1/events", {
    type: "lease.branch_adopted",
    lease_id: ctx.lease.id,
    task_id: ctx.lease.task_id,
    payload: { from: briefBranch, to: reported, source: "report" },
  }).catch(() => undefined);
}
