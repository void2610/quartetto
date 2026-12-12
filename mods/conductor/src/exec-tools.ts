// qt_exec_* (7.4)。lease を取得してアダプターで実行先を操作する。
// TL-03: タスクの状態ラベルは変えない。登録と受け付けは register.ts が行う。
import { type LeaseWithContext, WORK_KINDS } from "@quartetto/core/pure/executor";
import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { Caps } from "./caps.js";
import { linkReportedArtifacts, linkReportedPr } from "./exec-artifacts.js";
import { acceptanceBranchLines, adoptReportedBranch, execSetBranch } from "./exec-branches.js";
import { type Obj, adapterFor, fetchLeaseContext, noteSentAndPostWorking } from "./exec-context.js";
import { execAssign, execStart } from "./exec-dispatch.js";
import { reportedFinished } from "./exec-status.js";
import { HubRequestError, hubPost } from "./hub-client.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runCleanup, runCloseChecks } from "./lifecycle.js";
import { gateFinishedReport } from "./report-ci.js";
import { recordReportSeen } from "./report-seen.js";
import { state } from "./state.js";
import { toToolResult } from "./tools.js";

export { fetchLeaseContext, adapterFor } from "./exec-context.js";
export {
  acceptanceBranchLines,
  PRE_COMMIT_BRIEF_CONSTRAINT,
  briefConstraintsFor,
  adoptReportedBranch,
} from "./exec-branches.js";
export { linkReportedPr, linkReportedArtifacts } from "./exec-artifacts.js";
export {
  settleFinished,
  execStatusForLease,
  execNudgeForLease,
  execSendForLease,
  execApproveAutoForLease,
} from "./exec-status.js";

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

export function isExecToolName(name: string): boolean {
  return EXEC_TOOLS.some((def) => def.name === name);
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
