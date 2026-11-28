// claude-cloud アダプター (9.2)。mcp__claude-code-remote__* を $.tool.call で使う。
// 実物の $.tool.call は引数を tool と同じ階層に並べ、結果は
// { result: [{ type: "text", text: "<JSON>" }] } で返るため tool-result.ts でほどく。
import type { ExecStatus, ExecutorAdapter, LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { unwrapToolResult } from "../tool-result.js";
import { verifyFinished } from "./verify.js";

const REMOTE = "mcp__claude-code-remote__";

function sessionId(lease: LeaseWithContext): string {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
  return id;
}

function asRecord(value: unknown): Record<string, unknown> {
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

/** list_events の最後の応答だけを読む (9.2 log)。全文は読まない */
export function lastResponseText(events: unknown): string {
  const list = Array.isArray(events)
    ? events
    : ((asRecord(events).events as unknown[] | undefined) ?? []);
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = asRecord(list[i]);
    const text = ev.text ?? ev.content ?? ev.message;
    if (typeof text === "string" && text.length > 0) return text;
  }
  return "";
}

export function createClaudeCloudAdapter(caps: Caps): ExecutorAdapter {
  const call = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
    const res = await caps.toolCall({ tool: `${REMOTE}${name}`, ...input });
    if (!res || typeof res !== "object") return res;
    if ("deny" in res && typeof res.deny === "string") {
      throw new Error(`${name} が拒否されました: ${res.deny}`);
    }
    return unwrapToolResult(res);
  };

  async function lastResponse(lease: LeaseWithContext): Promise<string> {
    const events = await call("list_events", {
      session_id: sessionId(lease),
      kinds: ["assistant", "result"],
    });
    return lastResponseText(events);
  }

  return {
    kind: "claude-cloud",

    async start(lease, brief) {
      const result = asRecord(
        await call("create_session", {
          environment_id: lease.executor.config.environment_id,
          source_url: lease.project.repo,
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
          return { state: "working" };
        case "failed":
          return {
            state: "failed",
            reason: String(session.status_reason ?? session.error ?? "session failed"),
          };
        case "blocked": {
          const text = await lastResponse(lease);
          if (/usage|limit|上限/i.test(text)) return { state: "usage_limited" };
          return { state: "needs_input", questions: [text || "Worker が入力を待っています"] };
        }
        case "review_ready":
        case "completed":
          return verifyFinished(caps.toolCall, lease, await lastResponse(lease), caps.processRun);
        default:
          return { state: "working", note: `status_bucket: ${bucket}` };
      }
    },

    async send(lease, text) {
      await call("send_message", { session_id: sessionId(lease), message: text });
    },

    async cancel(lease) {
      await call("interrupt_session", { session_id: sessionId(lease) });
    },

    async close(lease) {
      await call("archive_session", { session_id: sessionId(lease) });
    },
  };
}
