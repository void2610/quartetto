// Console の「現状確認」: Conductor のターンを待たず、mod がその場で status を引いて Console に返す
import { type ExecStatus, type LeaseWithContext, adapterKindOf } from "@quartetto/core/pure/worker";
import { createAdapter } from "./adapters/registry.js";
import type { Caps } from "./caps.js";
import { fetchLeaseContext } from "./exec-tools.js";
import { hubGet, hubPost } from "./hub-client.js";
import { runnerStatus } from "./worker-instructions.js";

/** 最新の発言の長さの上限 (Console の会話で読める長さ) */
export const CHECK_TEXT_MAX = 2000;

const STATE_LABEL: Record<string, string> = {
  working: "作業中",
  needs_input: "判断待ち",
  usage_limited: "使用量の上限で待機",
  finished: "完了",
  failed: "失敗",
};

/** qt-report の塊を外す。画面から読んで囲みが崩れた形 (「qt-report」の行の後に JSON) も外す */
export function withoutQtReport(text: string): string {
  const fenced = text.replace(/```qt-report[\s\S]*?(```|$)/g, "");
  const lines = fenced.split("\n");
  const marker = lines.findIndex((line) => line.trim() === "qt-report");
  return (marker >= 0 ? lines.slice(0, marker) : lines).join("\n").trim();
}

/** 日本時間の「12/05 14:03」 */
export function formatJstMinute(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("month")}/${get("day")} ${get("hour")}:${get("minute")}`;
}

/** status から最新の発言を作る。finished は報告の要約、needs_input は問いも書く */
export function latestTextOf(status: ExecStatus, activityText: string | null): string {
  let text: string;
  if (status.state === "finished") text = status.report.summary;
  else if (status.state === "needs_input") text = status.questions.join("\n");
  else if (status.state === "failed") text = status.reason;
  else if (status.state === "usage_limited")
    text = `使用量の上限で待っています${status.resets_at ? `（${formatJstMinute(status.resets_at)} に戻る）` : ""}`;
  else text = status.note ?? activityText ?? "";
  const cleaned = withoutQtReport(text);
  if (!cleaned) return "（発言はまだありません）";
  return cleaned.length > CHECK_TEXT_MAX ? `${cleaned.slice(0, CHECK_TEXT_MAX)}…` : cleaned;
}

/** 1つの lease の現状を数行で書く */
export function leaseCheckText(
  ctx: { lease: LeaseWithContext["lease"]; worker: { id: string } },
  status: ExecStatus,
): string {
  const lease = ctx.lease as LeaseWithContext["lease"] & {
    last_activity_at?: string | null;
    activity_text?: string | null;
  };
  const last =
    ("last_activity_at" in status ? status.last_activity_at : undefined) ??
    lease.last_activity_at ??
    null;
  return [
    `${lease.id}（${ctx.worker.id}）`,
    `状態：${STATE_LABEL[status.state] ?? status.state}`,
    `最後に動いた時刻：${last ? `${formatJstMinute(last)}（日本時間）` : "分かりません"}`,
    `最新の発言：\n${latestTextOf(status, lease.activity_text ?? null)}`,
  ].join("\n");
}

export interface CheckOutcome {
  reply: string;
  /** 起こしの「お知らせ」に載せる1行 */
  infoLine: string;
}

/** check の発言を受け、そのタスクの active な lease の現状を、押した発言への返事として Console に出す */
export async function describeTaskWorkers(
  caps: Caps,
  hubUrl: string,
  msg: { id: string; ref: string },
): Promise<CheckOutcome> {
  const listed = (await hubGet(caps.fetch, hubUrl, "/v1/leases", {
    status: "active",
    task_id: msg.ref,
  }).catch(() => null)) as { items?: (LeaseWithContext["lease"] & { agent_id: string })[] } | null;
  let reply: string;
  const states: string[] = [];
  if (!listed) {
    reply = "現状を確かめられませんでした（Hub から稼働中の作業を引けませんでした）";
  } else if ((listed.items ?? []).length === 0) {
    reply = "このタスクに稼働中の Worker はいません";
  } else {
    const sections: string[] = [];
    for (const row of listed.items ?? []) {
      try {
        if (row.external_ref?.runner_request_id) {
          const status = await runnerStatus(caps.fetch, hubUrl, row);
          sections.push(leaseCheckText({ lease: row, worker: { id: row.agent_id } }, status));
          states.push(`${row.id} ${STATE_LABEL[status.state] ?? status.state}`);
          continue;
        }
        const ctx = await fetchLeaseContext(caps.fetch, hubUrl, row.id);
        const adapter = createAdapter(caps, adapterKindOf(ctx));
        if (!adapter) throw new Error(`知らない Worker の種類 ${adapterKindOf(ctx)}`);
        const status = await adapter.status(ctx);
        sections.push(leaseCheckText(ctx, status));
        states.push(`${row.id} ${STATE_LABEL[status.state] ?? status.state}`);
      } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        sections.push(`${row.id}（${row.agent_id}）\n状態を取れませんでした（${reason}）`);
        states.push(`${row.id} 状態を取れず`);
      }
    }
    reply = `現状確認\n\n${sections.join("\n\n")}`;
  }
  const summary = states.length > 0 ? states.join("、") : reply.split("\n")[0];
  return {
    reply,
    infoLine: `人間が ${msg.ref} の「現状確認」を押し、現状を返信しました：${summary}`,
  };
}

export async function checkTaskWorkers(
  caps: Caps,
  hubUrl: string,
  msg: { id: string; ref: string },
) {
  const result = await describeTaskWorkers(caps, hubUrl, msg);
  await hubPost(caps.fetch, hubUrl, "/v1/console/replies", {
    text: result.reply,
    in_reply_to: msg.id,
    finalized: true,
  }).catch(() => undefined);
  return result;
}
