import { parseQtReport } from "@quartetto/core/pure/report";
// claude-cloud アダプター (9.2)。mcp__claude-code-remote__* を $.tool.call で使う。
// 実物の $.tool.call は引数を tool と同じ階層に並べ、結果は
// { result: [{ type: "text", text: "<JSON>" }] } で返るため tool-result.ts でほどく。
import {
  type AgentAdapter,
  type ExecStatus,
  type LeaseWithContext,
  workerHostConfigOf,
} from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { unwrapToolResult } from "../tool-result.js";
import {
  FALLBACK_EVENTS_LIMITS,
  PERMISSION_EVENTS_LIMIT,
  RESPONSE_EVENTS_LIMIT,
  failedSessionStatus,
  isSessionUnreachable,
  isWaitingOnPermission,
  lastResponseText,
  pendingPermissionQuestion,
  readEventPage,
  unreachableMessage,
  usageLimitedStatus,
  workingSessionStatus,
} from "./session-events.js";
import { verifyFinished } from "./verify.js";

const REMOTE = "mcp__claude-code-remote__";

function sessionId(lease: LeaseWithContext): string {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
  return id;
}

/** create_session の source_url は git の URL を取るので、owner/name を GitHub の URL にする */
export function repoUrl(repo: string): string {
  return /^[a-z]+:\/\//i.test(repo) ? repo : `https://github.com/${repo.replace(/\.git$/, "")}`;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * 実セッションの状態値は SESSION_STATUS_BUCKET_COMPLETED のように接頭辞が付く。
 * 接頭辞を落として小文字へそろえる (2026-11-28 実セッションで確認)。
 */
export function normalizeBucket(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^SESSION_STATUS_BUCKET_/i, "")
    .toLowerCase();
}

/** claude-code-remote の道具を $.tool.call で呼び、結果をほどいて返す */
export async function callRemoteTool(
  caps: Caps,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const res = await caps.toolCall({ tool: `${REMOTE}${name}`, ...input });
  if (!res || typeof res !== "object") return res;
  if ("deny" in res && typeof res.deny === "string") {
    throw new Error(`${name} が拒否されました: ${res.deny}`);
  }
  const out = unwrapToolResult(res);
  // claude-code-remote の道具は結果を { ccr: {...} } で包んで返す (2026-12-04 実セッションで確認)
  const rec = asRecord(out);
  return "ccr" in rec && Object.keys(rec).length === 1 ? rec.ccr : out;
}

export function createClaudeCloudAdapter(caps: Caps): AgentAdapter {
  const call = (name: string, input: Record<string, unknown>): Promise<unknown> =>
    callRemoteTool(caps, name, input);

  async function lastResponse(lease: LeaseWithContext): Promise<string> {
    const events = await readEventPage(
      (limit) => call("list_events", { session_id: sessionId(lease), kinds: ["result"], limit }),
      [RESPONSE_EVENTS_LIMIT, ...FALLBACK_EVENTS_LIMITS],
    );
    return lastResponseText(events);
  }

  return {
    kind: "claude-cloud",

    async start(lease, brief, options) {
      const result = asRecord(
        await call("create_session", {
          ...(options?.model ? { model: options.model } : {}),
          environment_id: workerHostConfigOf(lease).environment_id,
          ...(lease.project.repo ? { source_url: repoUrl(lease.project.repo) } : {}),
          prompt: brief,
          title: `[qt] ${lease.task?.title ?? lease.lease.id}`,
          tags: ["quartetto", `lease:${lease.lease.id}`],
        }),
      );
      const id = result.session_id ?? result.id;
      if (typeof id !== "string" || !id)
        throw new Error("create_session が session_id を返しませんでした");
      return { external_ref: { session_id: id } };
    },

    async status(lease): Promise<ExecStatus> {
      const session = asRecord(await call("get_session", { session_id: sessionId(lease) }));
      const bucket = normalizeBucket(session.status_bucket ?? session.status);
      switch (bucket) {
        case "working":
          return workingSessionStatus((kinds, limit) =>
            call("list_events", { session_id: sessionId(lease), kinds, limit }),
          );
        case "failed":
          return failedSessionStatus(session);
        case "blocked": {
          if (isWaitingOnPermission(session)) {
            const events = await call("list_events", {
              session_id: sessionId(lease),
              kinds: ["control_request"],
              limit: PERMISSION_EVENTS_LIMIT,
            }).catch(() => null);
            return { state: "needs_input", questions: [pendingPermissionQuestion(events)] };
          }
          const text = await lastResponse(lease);
          // 報告を書いて問いを残したセッションも blocked に入る
          if (parseQtReport(text))
            return verifyFinished(caps.toolCall, lease, text, caps.processRun);
          const limited = usageLimitedStatus(session, text);
          if (limited) return limited;
          return { state: "needs_input", questions: [text || "Worker が入力を待っています"] };
        }
        case "review_ready":
        case "completed": {
          const text = await lastResponse(lease);
          if (isSessionUnreachable(session, { disconnected: false }) && !parseQtReport(text)) {
            return { state: "failed", reason: unreachableMessage(lease.worker.id) };
          }
          return verifyFinished(caps.toolCall, lease, text, caps.processRun);
        }
        default:
          return { state: "working", note: `status_bucket: ${bucket}` };
      }
    },

    async send(lease, text) {
      await call("send_message", { session_id: sessionId(lease), message: text });
    },

    // worker-reuse: 新しいセッションは作らず、引き継いだセッションへ指示書を送る
    async assign(lease, brief) {
      await call("send_message", { session_id: sessionId(lease), message: brief });
      return { external_ref: { ...(lease.lease.external_ref ?? {}) } };
    },

    // 起動に失敗してセッションの無い lease も返却できるよう、セッションが無ければ何もしない
    // lease を閉じずに今の動きだけを止める。同じセッションへ send で続きを送れる
    async interrupt(lease) {
      const id = lease.lease.external_ref?.session_id;
      if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
      await call("interrupt_session", { session_id: id });
    },

    async cancel(lease) {
      const id = lease.lease.external_ref?.session_id;
      if (typeof id === "string" && id) await call("interrupt_session", { session_id: id });
    },

    // セッションのアーカイブは後片付けの段 (lifecycle-steps.ts の claude-session) が行う
    async close() {},
  };
}
