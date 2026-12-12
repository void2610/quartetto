import { buildBrief } from "@quartetto/core/pure/brief";
// qt_exec_* (7.4)。lease を取得してアダプターで実行先を操作する。
// TL-03: タスクの状態ラベルは変えない。登録と受け付けは register.ts が行う。
import { isServiceOnlyUrl, normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import {
  type ExecutorAdapter,
  type LeaseWithContext,
  WORK_KINDS,
  adapterKindOf,
  requireBranchPolicy,
  workerModelFor,
} from "@quartetto/core/pure/executor";
import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { AutoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import type { Caps, HubFetch } from "./caps.js";
import { artifactDataWithDeploy } from "./deploy-gate.js";
import { createAdapter } from "./executors/registry.js";
import { isAcceptedReportBranch } from "./executors/verify.js";
import { HubRequestError, hubGet, hubPatch, hubPost, hubPut } from "./hub-client.js";
import { humanOriginRefusal } from "./human-origin.js";
import { noteSent } from "./lease-motion.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runBrief, runCleanup, runCloseChecks, runPrepare } from "./lifecycle.js";
import { gateFinishedReport } from "./report-ci.js";
import { recordReportSeen } from "./report-seen.js";
import { linkReportedVideos, reportKeyOf } from "./report-videos.js";
import { state } from "./state.js";
import { toToolResult } from "./tools.js";

type Obj = Record<string, unknown>;

export async function fetchLeaseContext(
  fetch: HubFetch,
  hubUrl: string,
  leaseId: string,
): Promise<LeaseWithContext> {
  const lease = (await hubGet(fetch, hubUrl, `/v1/leases/${leaseId}`)) as Obj;
  const project = (await hubGet(fetch, hubUrl, `/v1/projects/${String(lease.project_id)}`)) as Obj;
  const ctx: LeaseWithContext = {
    lease: lease as LeaseWithContext["lease"],
    // 互換の置き場。値はエージェント・台・提供先の行から組み立て、実行先の行は読まない (段6で外す)
    executor: {
      id: String(lease.agent_id ?? lease.executor_id),
      kind: "",
      capabilities: [],
      config: {},
    },
    project: project as LeaseWithContext["project"],
  };
  if (typeof lease.task_id === "string") {
    ctx.task = (await hubGet(
      fetch,
      hubUrl,
      `/v1/tasks/${lease.task_id}`,
    )) as LeaseWithContext["task"];
  }
  if (typeof lease.host_id === "string") {
    ctx.host = (await hubGet(
      fetch,
      hubUrl,
      `/v1/hosts/${lease.host_id}`,
    )) as LeaseWithContext["host"];
  }
  if (typeof lease.agent_id === "string") {
    ctx.agent = (await hubGet(
      fetch,
      hubUrl,
      `/v1/agents/${lease.agent_id}`,
    )) as LeaseWithContext["agent"];
    const control = ctx.agent?.config?.control_host;
    if (typeof control === "string") {
      ctx.controlHost =
        control === ctx.host?.id
          ? ctx.host
          : ((await hubGet(
              fetch,
              hubUrl,
              `/v1/hosts/${control}`,
            )) as LeaseWithContext["controlHost"]);
    }
  }
  if (typeof lease.provider_id === "string") {
    ctx.provider = (await hubGet(
      fetch,
      hubUrl,
      `/v1/providers/${lease.provider_id}`,
    )) as LeaseWithContext["provider"];
  }
  ctx.executor = {
    id: ctx.agent?.id ?? String(lease.executor_id),
    kind: adapterKindOf(ctx),
    capabilities: (ctx.agent?.abilities as string[] | undefined) ?? [],
    config: {
      ...(ctx.host?.config ?? {}),
      ...(ctx.agent?.config ?? {}),
      ...(ctx.provider
        ? {
            api_key_file: ctx.provider.api_key_file,
            base_url: ctx.provider.base_url,
            auth_env: ctx.provider.auth_env,
            model: ctx.provider.model,
          }
        : {}),
    },
  };
  return ctx;
}

export function adapterFor(caps: Caps, ctx: LeaseWithContext): ExecutorAdapter {
  const kind = adapterKindOf(ctx);
  const adapter = createAdapter(caps, kind);
  if (!adapter) throw new HubRequestError(0, "no_adapter", `${kind} のアダプターがありません`);
  return adapter;
}

export interface ExecToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export const EXEC_TOOLS: ExecToolDef[] = [
  {
    name: "qt_exec_start",
    description:
      "lease を取得し、指示書 (9.1) を組み立てて実行先で Worker を開始する。Claude は work_kind (code: sonnet / research・docs: opus、既定 code) か明示の model で選ぶ。互換 API と専用 CLI は実行先の設定を使う。アダプターが失敗したら lease とエラーを返す。acceptance には成果を確かめる条件だけを書き、ブランチ名や PR の出し方は書かない (QT-BRANCH・QT-PR で渡る。書くと断る)",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        task_id: { type: "string" },
        // エージェントの行。Claude API は provider_id で提供先も選べる。省くと Hub が優先の順に選ぶ
        agent_id: { type: "string" },
        provider_id: { type: "string" },
        // 互換 (段6で外す)。agent_id と同時には渡さない
        executor_id: { type: "string" },
        // エージェントの行 (Claude・Claude API・Muse) が入る台。Hub が台の決まりで確かめて lease に残す。省くと Hub が組める台を選ぶ (Muse は台なし)
        host_id: { type: "string" },
        requires: { type: "array", items: { type: "string" } },
        goal: { type: "string" },
        acceptance: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        extra: { type: "string" },
        branch: { type: "string" },
        // 種類で Worker のモデルを選ぶ (code: sonnet / research・docs: opus)。既定は code
        work_kind: { type: "string", enum: WORK_KINDS },
        // 指定すれば work_kind より優先する。別名 (sonnet / opus) で渡す
        model: { type: "string" },
        // G-17: Claude の Worker に渡すときの、Muse にできない理由。lease に控える
        claude_reason: { type: "string" },
      },
      // task_id は任意 (FIX-08)。無い場合は goal からタスクを自動で作る
      required: ["project_id", "goal", "acceptance"],
    },
  },
  {
    name: "qt_exec_status",
    description:
      "Worker の状態を共通状態 (EX-04) で返す。finished のときは検証済みの qt-report を含む。CI verify を使うプロジェクトで報告にコミットがあるときは、そのコミットの CI が決まるまで finished にせず、待っている間は working、落ちたら落ちた job と出力の末尾つきの needs_input を返す (差し戻しは Conductor が決める)。lease が返却済み (released) なら、報告と一緒に lease_released: true・released_at・release_reason・lease_closed_note を返す (state は報告のまま。Worker はもう居ない)",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_send",
    description:
      "Worker に追加入力を送る。qt_candidates の operations.send が after_turn ならターン終了後に送る。lease が返却済み (released) ならアダプターへは送らずエラーを返す (閉じた時刻と理由、付け直し方つき)。approve: true のときは文章ではなく画面の承認ボタンを押し、deny: true のときは許可しないボタンを押す (operations.approval が true の場合のみ)",
    inputSchema: {
      type: "object",
      properties: {
        lease_id: { type: "string" },
        text: { type: "string" },
        approve: { type: "boolean" },
        deny: { type: "boolean" },
      },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_cancel",
    description: "Worker を中断し、lease を返却する",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_assign",
    description:
      "qt_candidates の operations.reuse が true の場合、同じプロジェクトの次のタスクを終了済みの Worker のセッションに渡す。false なら qt_exec_start を使う。lease はタスクごとに取り直し、旧 lease は reassigned で返却する。担当と経過は新しい lease で Console に出る。閉じるか使い続けるかは Conductor の判断であり、この道具は新しいセッションも Unity も開かない",
    inputSchema: {
      type: "object",
      properties: {
        from_lease_id: { type: "string" },
        project_id: { type: "string" },
        task_id: { type: "string" },
        // エージェントの行。Claude API は provider_id で提供先も選べる。省くと Hub が優先の順に選ぶ
        agent_id: { type: "string" },
        provider_id: { type: "string" },
        // 互換 (段6で外す)。agent_id と同時には渡さない
        executor_id: { type: "string" },
        requires: { type: "array", items: { type: "string" } },
        goal: { type: "string" },
        acceptance: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        extra: { type: "string" },
        branch: { type: "string" },
        work_kind: { type: "string", enum: WORK_KINDS },
        model: { type: "string" },
      },
      required: ["from_lease_id", "goal", "acceptance"],
    },
  },
  {
    name: "qt_exec_set_branch",
    description:
      "途中で Worker に別のブランチを指示し直したとき、lease の QT-BRANCH (external_ref.brief_branch) を同じ名前に更新する。報告の検めが新しいブランチで通る",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" }, branch: { type: "string" } },
      required: ["lease_id", "branch"],
    },
  },
  {
    name: "qt_exec_close",
    description: "Worker の後片付け (アーカイブ等) をして、lease を返却する",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
];

/** 調べ物の閉じの確かめ (research-follow-up) が読めるよう、lease に作業の種類を残す */
function workKindOf(input: Record<string, unknown>): string {
  return WORK_KINDS.includes(input.work_kind as (typeof WORK_KINDS)[number])
    ? String(input.work_kind)
    : "code";
}

export function isExecToolName(name: string): boolean {
  return EXEC_TOOLS.some((def) => def.name === name);
}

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
async function briefBranchFor(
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
async function execSetBranch(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, String(input.lease_id));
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

async function execStart(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const fetch = caps.fetch;
  // FIX-08: task_id が無い場合は goal からタスクを自動で作る
  let taskId = typeof input.task_id === "string" && input.task_id ? input.task_id : null;
  const notAsked = await humanOriginRefusal(fetch, hubUrl, String(input.project_id), taskId);
  if (notAsked) throw new HubRequestError(409, "not_asked_by_human", notAsked);
  if (!taskId) {
    const title =
      String(input.goal ?? "")
        .split("\n")[0]
        ?.trim()
        .slice(0, 80) || "タスク";
    const task = (await hubPost(fetch, hubUrl, "/v1/tasks", {
      project_id: input.project_id,
      title,
      data: { goal: input.goal, acceptance: input.acceptance ?? [] },
    })) as Obj;
    taskId = String(task.id);
  }
  const lease = (await hubPost(fetch, hubUrl, "/v1/leases", {
    project_id: input.project_id,
    task_id: taskId,
    ...(typeof input.agent_id === "string" && input.agent_id ? { agent_id: input.agent_id } : {}),
    ...(typeof input.provider_id === "string" && input.provider_id
      ? { provider_id: input.provider_id }
      : {}),
    ...(typeof input.executor_id === "string" && input.executor_id
      ? { executor_id: input.executor_id }
      : {}),
    ...(typeof input.host_id === "string" && input.host_id ? { host_id: input.host_id } : {}),
    requires: input.requires,
  })) as Obj;
  const ctx = await fetchLeaseContext(fetch, hubUrl, String(lease.id));
  const prepared = await runPrepare(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  const refusal = prepared.refusal;
  const briefed = refusal
    ? { notes: [], brief: [] }
    : await runBrief(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  const notes = [...prepared.notes, ...briefed.notes];
  const prepareOut = notes.length > 0 ? { prepare: notes } : {};
  if (refusal) {
    const released = (await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `${refusal.code}: ${refusal.reason.slice(0, 200)}`,
    }).catch(() => null)) as Obj | null;
    return { lease: released ?? lease, error: refusal.reason, code: refusal.code, ...prepareOut };
  }
  // FIX-22 (9.1): 作業ブランチは Conductor が決めて QT-BRANCH で渡す。省略時は task ごとの既定名
  // FIX-26 (PJ-05): branch_policy が direct のプロジェクトでは QT-BRANCH は base で QT-PR は none
  // branch_policy の無いプロジェクトは補わずに止める。取った lease は返してから誤りにする
  let branchPr: { branch: string; pr: "open" | "none" };
  try {
    branchPr = await briefBranchFor(caps, hubUrl, ctx.project, input, taskId, String(lease.id));
  } catch (err) {
    await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `config_missing: ${String((err as Error).message).slice(0, 200)}`,
    }).catch(() => null);
    throw err;
  }
  const { branch, pr } = branchPr;
  const brief = buildBrief({
    lease_id: String(lease.id),
    task_id: taskId,
    branch,
    pr,
    goal: String(input.goal),
    acceptance: (input.acceptance as string[]) ?? [],
    constraints: briefConstraintsFor(input),
    extra:
      [input.extra as string | undefined, ...prepared.brief, ...briefed.brief]
        .filter(Boolean)
        .join("\n\n") || undefined,
  });
  const adapter = createAdapter(caps, adapterKindOf(ctx));
  if (!adapter) return { lease, error: `${adapterKindOf(ctx)} のアダプターがありません` };
  try {
    const policy = WORKER_PROFILES[adapter.kind].model;
    const model =
      policy === "api" || policy === "work_kind"
        ? workerModelFor(input.work_kind as string | undefined, input.model as string | undefined)
        : undefined;
    const { external_ref } = await adapter.start(ctx, brief, { model });
    // EX-05 の照合用に QT-BRANCH と QT-PR を lease の external_ref へ控える
    // 準備の段が控えた値 (別の作業フォルダなど) も残し、閉じるときの片付けが読めるようにする
    const refWithBranch = {
      ...(ctx.lease.external_ref ?? {}),
      ...(model ? { model } : {}),
      ...external_ref,
      brief_branch: branch,
      brief_pr: pr,
      work_kind: workKindOf(input),
      ...(input.claude_reason ? { claude_reason: String(input.claude_reason) } : {}),
    };
    const updated = (await hubPatch(fetch, hubUrl, `/v1/leases/${String(lease.id)}`, {
      external_ref_patch: refWithBranch,
    })) as Obj;
    return { lease: updated, external_ref: refWithBranch, ...prepareOut };
  } catch (err) {
    // FIX-64: 起動に失敗した lease を残すと返す手段が無く実行先を塞ぐので、アダプターが戻した後に返却する
    const message = err instanceof Error ? err.message : String(err);
    const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "start_failed", { hubUrl });
    const released = (await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `start_failed: ${message.slice(0, 200)}`,
    }).catch(() => null)) as Obj | null;
    return {
      lease: released ?? lease,
      error: message,
      // 9.3: 作業フォルダが汚れていて起動しなかったときは needs_input と分かるようにする
      ...(err instanceof HubRequestError ? { code: err.code } : {}),
      ...(cleanup.length > 0 ? { cleanup } : {}),
      ...prepareOut,
    };
  }
}

/**
 * worker-reuse (docs/design/worker-reuse.md の3節): 終わった Worker を閉じずに、
 * 同じプロジェクトの次のタスクを同じセッションへ渡す。
 * lease はタスクごとに取り直す (タスク1件に lease 1つ、の見え方を保つ)。
 * Unity の枠は確認しない: 新しい Unity は開かず、その Worker の Unity はすでに枠の中で数えられている。
 */
async function execAssign(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const fetch = caps.fetch;
  const fromLeaseId = String(input.from_lease_id);
  const oldCtx = await fetchLeaseContext(fetch, hubUrl, fromLeaseId);
  // 使い回しは同じプロジェクト・同じ実行先の次のタスク専用。別の指定は仕組みとして弾く
  if (
    typeof input.project_id === "string" &&
    input.project_id &&
    input.project_id !== String(oldCtx.lease.project_id ?? oldCtx.project.id)
  ) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じプロジェクトの次のタスク専用です (project_id が旧 lease と違います)",
      },
    };
  }
  const wantedAgent =
    typeof input.agent_id === "string" && input.agent_id
      ? input.agent_id
      : typeof input.executor_id === "string" && input.executor_id
        ? input.executor_id
        : null;
  if (wantedAgent && wantedAgent !== String(oldCtx.lease.agent_id ?? oldCtx.lease.executor_id)) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じエージェントの Worker 専用です (agent_id が旧 lease と違います)",
      },
    };
  }
  if (
    typeof input.provider_id === "string" &&
    input.provider_id &&
    input.provider_id !== String(oldCtx.lease.provider_id ?? "")
  ) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じ提供先の Worker 専用です (provider_id が旧 lease と違います)",
      },
    };
  }
  // Muse はサブチャットを分けても文脈の大部分を共有するので、作業ごとに新しいサブチャットを使い、使い回さない
  const adapter = adapterFor(caps, oldCtx);
  if (!WORKER_PROFILES[adapter.kind].reuse) {
    return {
      error: {
        code: "validation_failed",
        message: `${adapter.kind} はタスクごとに分けます。次のタスクは qt_exec_start で新しい Worker に渡してください`,
      },
    };
  }
  const projectId = String(oldCtx.project.id);
  const agentId = String(oldCtx.lease.agent_id ?? oldCtx.lease.executor_id);
  // task_id が無い場合は goal からタスクを作る (FIX-08 と同じ)
  let taskId = typeof input.task_id === "string" && input.task_id ? input.task_id : null;
  // 人間が頼んでいない作業は、タスクを作る前・旧 lease を返す前に止める
  const notAsked = await humanOriginRefusal(fetch, hubUrl, projectId, taskId);
  if (notAsked) throw new HubRequestError(409, "not_asked_by_human", notAsked);
  if (!taskId) {
    const title =
      String(input.goal ?? "")
        .split("\n")[0]
        ?.trim()
        .slice(0, 80) || "タスク";
    const task = (await hubPost(fetch, hubUrl, "/v1/tasks", {
      project_id: projectId,
      title,
      data: { goal: input.goal, acceptance: input.acceptance ?? [] },
    })) as Obj;
    taskId = String(task.id);
  }
  // branch_policy の無いプロジェクトは、旧 lease を返す前に補わずに止める
  requireBranchPolicy(oldCtx.project.config, oldCtx.project.id);
  const model = adapter.modelForAssignment?.(
    oldCtx,
    workerModelFor(input.work_kind as string | undefined, input.model as string | undefined),
  );
  const carriedRef: Obj = { ...(oldCtx.lease.external_ref ?? {}) };
  // 先に旧 lease を返さないと、同じフォルダに Worker は1つという Hub の制約に新しい lease が引っかかる
  await hubPost(fetch, hubUrl, `/v1/leases/${fromLeaseId}/release`, { reason: "reassigned" });
  // 同じ Worker は同じ台で続ける
  const hostId = typeof oldCtx.lease.host_id === "string" ? oldCtx.lease.host_id : null;
  const lease = (await hubPost(fetch, hubUrl, "/v1/leases", {
    project_id: projectId,
    task_id: taskId,
    agent_id: agentId,
    ...(typeof oldCtx.lease.provider_id === "string"
      ? { provider_id: oldCtx.lease.provider_id }
      : {}),
    ...(hostId ? { host_id: hostId } : {}),
    requires: input.requires,
  })) as Obj;
  const { branch, pr } = await briefBranchFor(
    caps,
    hubUrl,
    oldCtx.project,
    input,
    taskId,
    String(lease.id),
  );
  // 指示書の段は新しいタスクを見る。タスクを読めなければ旧タスクの文を載せないよう、タスク無しで走らせる
  const briefCtx: LeaseWithContext = {
    ...oldCtx,
    lease: lease as LeaseWithContext["lease"],
    task: undefined,
  };
  const newTask = await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`).catch(() => null);
  if (newTask) briefCtx.task = newTask as LeaseWithContext["task"];
  const briefed = await runBrief(LIFECYCLE_STEPS, caps, briefCtx, { hubUrl });
  const brief = buildBrief({
    lease_id: String(lease.id),
    task_id: taskId,
    branch,
    pr,
    goal: String(input.goal),
    acceptance: (input.acceptance as string[]) ?? [],
    constraints: briefConstraintsFor(input),
    extra:
      [input.extra as string | undefined, ...briefed.brief].filter(Boolean).join("\n\n") ||
      undefined,
  });
  const briefOut = briefed.notes.length > 0 ? { prepare: briefed.notes } : {};
  try {
    // 旧セッションへの手がかりと、引き継ぎの出どころを新しい lease に残す
    const refWithCarry: Obj = {
      ...carriedRef,
      brief_branch: branch,
      brief_pr: pr,
      ...(model ? { model } : {}),
      work_kind: workKindOf(input),
      assigned_from_lease_id: fromLeaseId,
    };
    const patched = (await hubPatch(fetch, hubUrl, `/v1/leases/${String(lease.id)}`, {
      external_ref_patch: refWithCarry,
    })) as Obj;
    const newCtx = await fetchLeaseContext(fetch, hubUrl, String(lease.id));
    // external_ref は Hub 側の浅いマージ済みのものを使う (fetch し直した文脈が正)
    newCtx.lease.external_ref = (patched.external_ref as Obj | undefined) ??
      newCtx.lease.external_ref ?? { ...refWithCarry };
    let assignedRef: Obj = { ...refWithCarry };
    if (adapter.assign) {
      const { external_ref } = await adapter.assign(newCtx, brief, { model });
      assignedRef = { ...refWithCarry, ...external_ref };
    } else {
      // assign の無いアダプターは send が続きの指示になる (cli 系の followup、muse の返信)
      await adapter.send(newCtx, brief);
    }
    const updated = (await hubPatch(fetch, hubUrl, `/v1/leases/${String(lease.id)}`, {
      external_ref_patch: assignedRef,
    })) as Obj;
    return {
      lease: updated,
      external_ref: assignedRef,
      assigned_from_lease_id: fromLeaseId,
      ...briefOut,
    };
  } catch (err) {
    // 渡せなかった lease を残すと実行先を塞ぐので返却する (start の起動失敗と同じ扱い)
    const message = err instanceof Error ? err.message : String(err);
    const released = (await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `assign_failed: ${message.slice(0, 200)}`,
    }).catch(() => null)) as Obj | null;
    return {
      lease: released ?? lease,
      error: message,
      ...(err instanceof HubRequestError ? { code: err.code } : {}),
    };
  }
}

/** PR-01: EX-05 で確かめた報告の PR を Hub の artifact に結びつける。
 *  webhook の artifact が先にあれば task_id と lease_id を足し、無いままなら
 *  App の設定漏れを疑って question_to_human を登録する */
export async function linkReportedPr(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { pr?: string | null } },
): Promise<void> {
  if (status.state !== "finished" || !status.report?.pr) return;
  const fetch = caps.fetch;
  const ref = status.report.pr;
  const prs = (await hubGet(fetch, hubUrl, "/v1/prs", { limit: "500" }).catch(() => ({
    items: [] as { ref: string }[],
  }))) as { items?: { ref: string }[] };
  const found = (prs.items ?? []).some((p) => p.ref === ref);
  if (!found) {
    await hubPost(fetch, hubUrl, "/v1/agenda", {
      kind: "question_to_human",
      content: `PR ${ref} が Hub に記録されていません。GitHub App の設定 (webhook の配信先と対象リポジトリ) を確認してください`,
      ref,
    }).catch(() => undefined);
  }
  await hubPut(fetch, hubUrl, "/v1/artifacts", {
    kind: "pr",
    ref,
    task_id: ctx.lease.task_id,
    lease_id: ctx.lease.id,
  }).catch(() => undefined);
}

/** 報告の成果物のうち人間がブラウザで開ける URL を、タスクの成果物に結ぶ。Console のタスクから途中経過を見られるようにする */
export async function linkReportedArtifacts(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { artifacts?: readonly { kind: string; ref: string }[] } },
): Promise<void> {
  if (status.state !== "finished") return;
  const reported = status.report?.artifacts ?? [];
  const wanted = reported.filter(
    (a) => a.kind !== "pr" && /^https:\/\//.test(a.ref) && !isServiceOnlyUrl(a.ref),
  );
  const hasMedia = reported.some((a) => a.kind === "video" || a.kind === "image");
  const taskId = ctx.lease.task_id;
  if ((wanted.length === 0 && !hasMedia) || !taskId) return;
  const fetch = caps.fetch;
  // 見回りのたびに書き直さないよう、もう結んだものは飛ばす
  const linked = (await hubGet(fetch, hubUrl, "/v1/artifacts", {
    task_id: taskId,
    limit: "200",
  }).catch(() => null)) as {
    items?: { kind: string; ref: string; data?: Record<string, unknown> | null }[];
  } | null;
  if (!linked) return;
  if (hasMedia) {
    await linkReportedVideos(
      caps,
      hubUrl,
      ctx,
      reported,
      linked.items ?? [],
      reportKeyOf(status.report),
    );
  }
  const have = new Map((linked.items ?? []).map((a) => [`${a.kind} ${a.ref}`, a]));
  for (const a of wanted) {
    const kind = normalizeArtifactKind(a.kind, a.ref);
    const existing = have.get(`${kind} ${a.ref}`);
    // もう結んであるものは飛ばす。ただし面の判定の無いコミットは、判定を付けて上書き登録する
    if (existing && (kind !== "commit" || existing.data?.deploy)) continue;
    const data = await artifactDataWithDeploy(
      caps.processRun,
      caps.sessionRoot?.() ?? null,
      a.kind,
      a.ref,
    );
    if (existing && !data) continue;
    await hubPut(fetch, hubUrl, "/v1/artifacts", {
      kind: a.kind,
      ref: a.ref,
      task_id: taskId,
      lease_id: ctx.lease.id,
      ...(data ? { data } : {}),
    }).catch(() => undefined);
  }
}

/** lease が返却済みか。Hub の lease に status が無い (古い形) ときは生きているとみなす */
function isReleased(ctx: LeaseWithContext): boolean {
  return (ctx.lease as { status?: string }).status === "released";
}

/** 取り消されたタスクの lease には送らない。送ると、人間が止めたはずの作業が動き続ける */
function cancelledTaskError(ctx: LeaseWithContext): { code: string; message: string } | null {
  const task = ctx.task as { status?: string; updated_at?: string } | undefined;
  if (task?.status !== "cancelled") return null;
  return {
    code: "task_cancelled",
    message: `タスク ${ctx.lease.task_id} は ${task.updated_at ?? "不明な時刻"} に取り消されたため、何も送っていません。取り消しは人間の判断です。再開が必要なら人間に確かめてください`,
  };
}

/** 返却済みの lease の説明。閉じた時刻・理由と、Worker の付け直し方 */
export function releasedNote(ctx: LeaseWithContext): string {
  const l = ctx.lease as { released_at?: string | null; release_reason?: string | null };
  return `この lease は ${l.released_at ?? "不明な時刻"} に閉じました (理由: ${l.release_reason ?? "不明"})。同じタスクに Worker を付け直すなら qt_exec_start (同じ Mac・同じプロジェクトの Worker が生きていれば qt_exec_assign) を使ってください`;
}

/** tool.call で届いた qt_exec_* の呼び出しを実行する */
/** 送ったことを Hub の Worker 状態にも残し、済み・返事待ちのままにしない */
async function noteSentAndPostWorking(
  fetch: HubFetch,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
): Promise<void> {
  const wasWorking = state.execStatusCache[lease.id]?.state === "working";
  noteSent(lease.id, new Date());
  if (!wasWorking) {
    await hubPost(fetch, hubUrl, "/v1/events", {
      type: "worker.status",
      lease_id: lease.id,
      task_id: lease.task_id,
      payload: { state: "working", source: "mod", epoch: state.leaseEpoch[lease.id] ?? 0 },
    }).catch(() => undefined);
  }
}

export async function runExecTool(
  caps: Caps,
  hubUrl: string,
  name: string,
  rawInput: Obj,
): Promise<unknown> {
  const def = EXEC_TOOLS.find((d) => d.name === name);
  if (!def) return { error: { code: "not_found", message: `未知のツールです: ${name}` } };
  const validationErrors = validateJsonSchema(def.inputSchema, rawInput);
  if (validationErrors.length > 0) {
    return { error: { code: "validation_failed", message: validationErrors.join("; ") } };
  }
  const fetch = caps.fetch;
  const input = rawInput;
  if (def.name === "qt_exec_start" || def.name === "qt_exec_assign") {
    const lines = acceptanceBranchLines((input.acceptance as string[] | undefined) ?? []);
    if (lines.length > 0) {
      return {
        error: {
          code: "validation_failed",
          message: `受け入れ条件にブランチや PR の出し方の行があります（${lines.join(" / ")}）。ブランチと PR の扱いは QT-BRANCH・QT-PR で渡り、direct のプロジェクトでは食い違うので、受け入れ条件から外して呼び直してください`,
        },
      };
    }
  }
  try {
    switch (def.name) {
      case "qt_exec_start":
        return await execStart(caps, hubUrl, input);
      case "qt_exec_assign":
        return await execAssign(caps, hubUrl, input);
      case "qt_exec_set_branch":
        return await execSetBranch(caps, hubUrl, input);
      case "qt_exec_status": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        const observedEpoch = state.leaseEpoch[ctx.lease.id] ?? 0;
        const observedAt = Date.now();
        const rawStatus = await adapterFor(caps, ctx).status(ctx);
        if (observedEpoch < (state.leaseEpoch[ctx.lease.id] ?? 0)) {
          return { state: "working", note: "送った後の新しい段の報告はまだありません" };
        }
        // 報告の受け取りの関門: コミットの CI が決まるまで finished にしない (report-ci.ts)。
        // 返却済みの lease は受け取りが済んでいるので関門にかけない
        const gated = isReleased(ctx)
          ? rawStatus
          : await gateFinishedReport(caps, hubUrl, ctx, rawStatus);
        const status = {
          ...gated,
          observed_epoch: observedEpoch,
          observed_at: observedAt,
        } as typeof gated & { observed_epoch: number; observed_at: number };
        if (!isReleased(ctx)) {
          await recordReportSeen(fetch, hubUrl, ctx.lease, status).catch(() => false);
        }
        await adoptReportedBranch(caps, hubUrl, ctx, status);
        await linkReportedPr(caps, hubUrl, ctx, status);
        await linkReportedArtifacts(caps, hubUrl, ctx, status);
        if (isReleased(ctx)) {
          return {
            ...(status as Obj),
            lease_released: true,
            released_at: ctx.lease.released_at ?? null,
            release_reason: ctx.lease.release_reason ?? null,
            lease_closed_note: releasedNote(ctx),
          };
        }
        return status as Obj;
      }
      case "qt_exec_send": {
        if (input.approve === true && input.deny === true) {
          return {
            error: {
              code: "validation_failed",
              message: "qt_exec_send の approve と deny は同時に指定できません",
            },
          };
        }
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        if (isReleased(ctx)) {
          return {
            error: {
              code: "lease_released",
              message: `lease ${ctx.lease.id} は返却済みで Worker は居ないため、何も送っていません。${releasedNote(ctx)}`,
            },
          };
        }
        const cancelled = cancelledTaskError(ctx);
        if (cancelled) return { error: cancelled };
        const adapter = adapterFor(caps, ctx);
        if (input.approve === true) {
          if (!adapter.approve) {
            return {
              error: {
                code: "validation_failed",
                message: `executor kind ${ctx.executor.kind} は承認ボタンの操作に対応していません`,
              },
            };
          }
          await adapter.approve(ctx);
          await noteSentAndPostWorking(fetch, hubUrl, ctx.lease);
          return { ok: true };
        }
        if (input.deny === true) {
          if (!adapter.deny) {
            return {
              error: {
                code: "validation_failed",
                message: `executor kind ${ctx.executor.kind} は許可を断る操作に対応していません`,
              },
            };
          }
          await adapter.deny(ctx);
          await noteSentAndPostWorking(fetch, hubUrl, ctx.lease);
          return { ok: true };
        }
        if (typeof input.text !== "string" || !input.text) {
          return {
            error: {
              code: "validation_failed",
              message: "qt_exec_send には text か approve: true か deny: true が要ります",
            },
          };
        }
        await adapter.send(ctx, input.text);
        await noteSentAndPostWorking(fetch, hubUrl, ctx.lease);
        return { ok: true };
      }
      case "qt_exec_cancel": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        // 動いている Worker を先に止める。周りを先に片付けると、Worker が Unity などを開き直しうる
        await adapterFor(caps, ctx).cancel(ctx);
        const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "cancelled", { hubUrl });
        const lease = (await hubPost(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}/release`,
          { reason: "cancelled" },
        )) as Obj;
        return { ok: true, lease, cleanup };
      }
      case "qt_exec_close": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        const refusal = await runCloseChecks(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
        if (refusal) throw new HubRequestError(409, refusal.code, refusal.reason);
        // 済んだ報告の無いまま閉じたら、タスクを完了にせず中断にする (docs/design/task-state.md)
        const reason = (await reportedFinished(caps, ctx)) ? "closed" : "stopped";
        // 作業フォルダを base に戻す (adapter.close) 前に Unity などを閉じ、開いたままのエディターに切り替えを読ませない
        const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "closed", { hubUrl });
        await adapterFor(caps, ctx).close(ctx);
        const lease = (await hubPost(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}/release`,
          { reason },
        )) as Obj;
        return { ok: true, lease, cleanup, reason };
      }
      default:
        throw new HubRequestError(0, "unknown_tool", `unknown exec tool ${def.name}`);
    }
  } catch (err) {
    return toToolResult(err);
  }
}

/** Worker が済んだと報告したか。見回りで見た状態が finished でなければ、閉じる前にいまの状態を引き直す */
async function reportedFinished(caps: Caps, ctx: LeaseWithContext): Promise<boolean> {
  if (state.execStatusCache[ctx.lease.id]?.state === "finished") return true;
  const adapter = adapterFor(caps, ctx);
  return settleFinished(() => adapter.status(ctx).catch(() => null), caps.clockSleep);
}

const REPORT_SETTLE_TRIES = 10;
const REPORT_SETTLE_MS = 3000;

// Worker が qt-report を書いてからターンが閉じるまでの数秒に閉じると中断に数えるので、報告が見えている間は閉じるのを待つ
export async function settleFinished(
  read: () => Promise<{ state: string; note?: string } | null>,
  sleep: ((ms: number) => Promise<unknown>) | undefined,
  tries = REPORT_SETTLE_TRIES,
): Promise<boolean> {
  for (let i = 0; ; i++) {
    const now = await read();
    if (now?.state === "finished") return true;
    const reporting = now?.state === "working" && (now.note ?? "").includes("```qt-report");
    if (!reporting || !sleep || i >= tries) return false;
    await sleep(REPORT_SETTLE_MS);
  }
}

/** WK-03 用: 起床ループからアダプターの status を引く */
export async function execStatusForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
): Promise<{
  state: string;
  questions?: string[];
  note?: string;
  last_activity_at?: string;
  published_artifacts?: { ref: string; title?: string }[];
  stop_visible?: boolean | null;
  busy?: boolean | null;
  panel_status?: string | null;
  panel_state?: "unknown";
  last_message_head?: string | null;
  thread_open_items?: number | null;
  panel_active_last?: string | null;
  observed_epoch?: number;
  observed_at?: number;
} | null> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = createAdapter(caps, adapterKindOf(ctx));
  if (!adapter) return null;
  const observedEpoch = state.leaseEpoch[lease.id] ?? 0;
  const observedAt = Date.now();
  const rawStatus = await adapter.status(ctx);
  // 見回りでも qt_exec_status と同じ受け取りの関門を通す (CI の間は finished にしない)
  const status = await gateFinishedReport(caps, hubUrl, ctx, rawStatus);
  await adoptReportedBranch(caps, hubUrl, ctx, status);
  await linkReportedPr(caps, hubUrl, ctx, status);
  await linkReportedArtifacts(caps, hubUrl, ctx, status);
  return { ...status, observed_epoch: observedEpoch, observed_at: observedAt } as {
    state: string;
    questions?: string[];
    note?: string;
    last_activity_at?: string;
    published_artifacts?: { ref: string; title?: string }[];
    stop_visible?: boolean | null;
    busy?: boolean | null;
    panel_status?: string | null;
    panel_state?: "unknown";
    last_message_head?: string | null;
    thread_open_items?: number | null;
    panel_active_last?: string | null;
    observed_epoch?: number;
    observed_at?: number;
  };
}

/** FIX-11 用: 起床ループから Worker へ文章を送る */
/** 急かしでも作業は止めない (2026-12-12: 長いコマンドの最中を止めてしまった)。
 *  送った文は区切りで読まれる。止めるかどうかは Conductor が決める */
export async function execNudgeForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  await adapterFor(caps, ctx).send(ctx, text);
  noteSent(lease.id, new Date(), { stage: false });
}

export async function execSendForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  await adapterFor(caps, ctx).send(ctx, text);
  await noteSentAndPostWorking(caps.fetch, hubUrl, ctx.lease);
}

/**
 * 見張り用: 自動で押してよい表に合う承認だけを、Conductor を起こさずに押す。
 * 対応しない実行先・押せなかったときは例外にし、呼び出し側 (wake) が
 * いまどおり Conductor の起こしに出す。Hub への記録は wake が1件書くので、
 * ここでは worker.status を重ねて書かない
 */
export async function execApproveAutoForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  approval: AutoPermissionApproval,
): Promise<{ chat_title: string | null }> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = adapterFor(caps, ctx);
  if (!adapter.approveAuto) {
    throw new Error(`executor kind ${ctx.executor.kind} は自動承認に対応していません`);
  }
  return adapter.approveAuto(ctx, approval);
}
