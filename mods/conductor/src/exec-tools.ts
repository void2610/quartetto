import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
// qt_exec_* は Runner の依頼と、移行前から稼働中の lease の両方を扱う。
// TL-03: タスクの状態ラベルは変えない。登録と受け付けは register.ts が行う。
import { type LeaseWithContext, WORK_KINDS } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import { acceptanceBranchLines, execSetBranch } from "./exec-branches.js";
import { execCancelLease, execCloseLease } from "./exec-close.js";
import { type Obj, adapterFor, fetchLeaseContext } from "./exec-context.js";
import { execAssign, execStart } from "./exec-dispatch.js";
import { isReleased, observeWorker } from "./exec-status.js";
import { HubRequestError, hubGet, hubPost } from "./hub-client.js";
import { noteSentAndPostWorking } from "./lease-motion.js";
import { waitForPrimary } from "./primary-wait.js";
import { toToolResult } from "./tools.js";
import {
  enqueueInstruction,
  instructionHistory,
  instructionResult,
  runnerPermission,
  runnerStatus,
  submitInstruction,
  supportsInstructions,
} from "./worker-instructions.js";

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
      "Worker を開始する。通常は agent_id を省き、プライマリへ自動割り当てする。primary_busy なら空きの通知を待ち、同じ task_id で再試行する。並列実行を優先するときだけ parallel: true。ユーザーの担当指定は agent_id を使う。Claude の共有枠は明示指定と claude_reason が必要。Claude は work_kind (code: sonnet / research・docs: opus、既定 code) か明示の model で選ぶ。互換 API と専用 CLI はエージェントの設定を使う。runner_status が queued なら起動待ち。実行結果は同じ lease の qt_exec_status で確認する。acceptance には成果を確かめる条件だけを書き、ブランチ名や PR の出し方は書かない (QT-BRANCH・QT-PR で渡る。書くと断る)",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        task_id: { type: "string" },
        // エージェントの行。Claude API は provider_id で提供先も選べる。省くと Hub が優先の順に選ぶ
        agent_id: { type: "string" },
        parallel: { type: "boolean" },
        provider_id: { type: "string" },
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
        // G-17: Claude の Worker に渡すときの、Claude が必要な理由。lease に記録する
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
      "Worker に追加指示を送る。実行中でも受け付け、operations.send が after_turn なら同じ会話の次のターンまで Hub に保存する。再試行には同じ request_id を使う。instruction.state は送信状況であり、指示が反映されたかは結果で確認する。lease が返却済み (released) ならアダプターへは送らずエラーを返す (閉じた時刻と理由、付け直し方つき)。approve: true のときは文章ではなく画面の承認ボタンを押し、deny: true のときは許可しないボタンを押す (operations.approval が true の場合のみ)。Runner 担当時の承認・拒否には qt_exec_status が返す permission_id も渡す",
    inputSchema: {
      type: "object",
      properties: {
        lease_id: { type: "string" },
        text: { type: "string" },
        request_id: { type: "string" },
        permission_id: { type: "string" },
        approve: { type: "boolean" },
        deny: { type: "boolean" },
      },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_cancel",
    description:
      "Worker の停止を依頼する。タスクは取り消さない。pending が true なら Runner が停止を確認中で、lease の返却は qt_exec_status で確認できる",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_assign",
    description:
      "qt_candidates の operations.reuse が true なら、正常に終了して lease を返した Runner の会話を同じプロジェクトの別タスクで再開する。担当・ホスト・提供先を維持し、新しい lease で予約する。起動は qt_exec_status で確認する。再利用できない場合は qt_exec_start を使う",
    inputSchema: {
      type: "object",
      properties: {
        from_lease_id: { type: "string" },
        project_id: { type: "string" },
        task_id: { type: "string" },
        // エージェントの行。Claude API は provider_id で提供先も選べる。省くと Hub が優先の順に選ぶ
        agent_id: { type: "string" },
        provider_id: { type: "string" },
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
    description:
      "Worker が終了し検収条件を満たしたら後片付けをして lease を返却する。pending が true なら処理中。中断には qt_exec_cancel を使う",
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
  return `この lease は ${l.released_at ?? "不明な時刻"} に閉じました (理由: ${l.release_reason ?? "不明"})。同じタスクは qt_exec_start で依頼し直してください。正常終了した会話を同じプロジェクトの別タスクで再利用できる場合は qt_exec_assign を使えます`;
}

/** tool.call で届いた qt_exec_* の呼び出しを実行する */
export async function runExecTool(
  caps: Caps,
  hubUrl: string,
  name: string,
  rawInput: Obj,
  toolUseId?: string,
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
        return await execStart(caps, hubUrl, input, toolUseId);
      case "qt_exec_assign":
        return await execAssign(caps, hubUrl, input, toolUseId);
      case "qt_exec_set_branch":
        return await execSetBranch(caps, hubUrl, input);
      case "qt_exec_status": {
        const lease = (await hubGet(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}`,
        )) as LeaseWithContext["lease"];
        if (lease.external_ref?.runner_request_id) return await runnerStatus(fetch, hubUrl, lease);
        const observation = await observeWorker(
          caps,
          hubUrl,
          String(input.lease_id),
          "manual",
          lease,
        );
        if (!observation)
          return { state: "working", note: "送った後の新しい段の報告はまだありません" };
        const { ctx, status: raw } = observation;
        const status = { ...raw, ...(await instructionHistory(fetch, hubUrl, ctx.lease)) };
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
        const lease = (await hubGet(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}`,
        )) as LeaseWithContext["lease"];
        const requestId = typeof input.request_id === "string" ? input.request_id : toolUseId;
        if (
          lease.external_ref?.runner_request_id &&
          !input.approve &&
          !input.deny &&
          typeof input.text === "string" &&
          supportsInstructions(lease)
        )
          return instructionResult(
            await enqueueInstruction(fetch, hubUrl, lease, input.text, requestId),
          );
        const ctx = await fetchLeaseContext(
          fetch,
          hubUrl,
          String(input.lease_id),
          lease.external_ref?.runner_request_id && (input.approve === true || input.deny === true)
            ? await runnerPermission(fetch, hubUrl, lease, input.permission_id)
            : undefined,
          lease,
        );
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
                message: `agent kind ${ctx.worker.kind} は承認ボタンの操作に対応していません`,
              },
            };
          }
          const pressed = await adapter.approve(ctx);
          // 押した内容が返ったときだけ残すのは、押せなかった記録を作らないため
          if (pressed?.card_kind && pressed.button) {
            await hubPost(fetch, hubUrl, "/v1/events", {
              type: "lease.watch",
              lease_id: ctx.lease.id,
              task_id: ctx.lease.task_id,
              payload: {
                action: "permission_approved",
                detail: `${pressed.chat_title ? `サイドチャット「${pressed.chat_title}」` : "この lease のサブチャット"}で承認「${pressed.card_kind}」を「${pressed.button}」で許可しました`,
                card_kind: pressed.card_kind,
                button: pressed.button,
                permission_chat_title: pressed.chat_title ?? null,
              },
            }).catch(() => undefined);
          }
          await noteSentAndPostWorking(fetch, hubUrl, ctx.lease);
          return {
            ok: true,
            ...(pressed?.card_kind && pressed.button
              ? { card_kind: pressed.card_kind, button: pressed.button }
              : {}),
          };
        }
        if (input.deny === true) {
          if (!adapter.deny) {
            return {
              error: {
                code: "validation_failed",
                message: `agent kind ${ctx.worker.kind} は許可を断る操作に対応していません`,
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
        if (supportsInstructions(ctx.lease))
          return instructionResult(
            await submitInstruction(
              caps,
              hubUrl,
              ctx,
              adapter,
              input.text,
              requestId,
              noteSentAndPostWorking,
            ),
          );
        await adapter.send(ctx, input.text);
        await noteSentAndPostWorking(fetch, hubUrl, ctx.lease);
        return { ok: true };
      }
      case "qt_exec_cancel":
        return await execCancelLease(caps, hubUrl, String(input.lease_id));
      case "qt_exec_close":
        return await execCloseLease(caps, hubUrl, String(input.lease_id));
      default:
        throw new HubRequestError(0, "unknown_tool", `unknown exec tool ${def.name}`);
    }
  } catch (err) {
    if (
      caps.runtime !== "session" &&
      def.name === "qt_exec_start" &&
      err instanceof HubRequestError &&
      err.code === "primary_busy" &&
      typeof err.details?.task_id === "string"
    ) {
      await waitForPrimary(caps, err.details.task_id, input);
    }
    return toToolResult(err);
  }
}
