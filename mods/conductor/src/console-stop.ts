import { adapterKindOf } from "@quartetto/core/pure/worker";
import { createAdapter } from "./adapters/registry.js";
import type { Caps } from "./caps.js";
import { fetchLeaseContext } from "./exec-tools.js";
import { hubGet, hubPost } from "./hub-client.js";
import { noteSent } from "./lease-motion.js";
// 一時停止は会話と lease を残し、Conductor からの続きの指示を待つ。
import { controlRunner, workerLease } from "./runner-client.js";

interface ActiveLeaseRow {
  id: string;
  agent_id: string;
  acquired_at?: string;
  external_ref?: Record<string, unknown>;
}

export interface StopOutcome {
  /** Console の会話に出した返事 */
  reply: string;
  /** Conductor を起こす文に添える1行 */
  wakeNote: string;
}

/** 1つの lease の Worker を止める。止めた・止められなかったを1行で返す */
async function interruptLease(
  caps: Caps,
  hubUrl: string,
  row: ActiveLeaseRow,
): Promise<{ ok: boolean; pending?: boolean; line: string }> {
  const label = `${row.id}（${row.agent_id}）`;
  try {
    if (row.external_ref?.runner_request_id) {
      const lease = await workerLease(caps.fetch, hubUrl, row.id);
      const result = await controlRunner(caps.fetch, hubUrl, lease, { action: "interrupt" });
      if (!result.pending) return { ok: false, line: `${label}：すでに作業が終了しています` };
      return { ok: true, pending: true, line: `${label}：一時停止を依頼しました` };
    }
    const ctx = await fetchLeaseContext(caps.fetch, hubUrl, row.id);
    const adapter = createAdapter(caps, adapterKindOf(ctx));
    if (!adapter?.interrupt) {
      return {
        ok: false,
        line: `${label}：このエージェントには今の動きだけを止める口がありません`,
      };
    }
    await adapter.interrupt(ctx);
    noteSent(row.id, new Date(), { nextState: "unknown", stage: false });
    return { ok: true, line: `${label}：止めました` };
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    return { ok: false, line: `${label}：止められませんでした（${reason}）` };
  }
}

/** stop の発言を受け、そのタスクの active な lease の Worker をすべて止めて、結果を Console に返事として出す */
export async function interruptTaskWorkers(
  caps: Caps,
  hubUrl: string,
  msg: { id: string; ref: string; created_at?: string },
): Promise<StopOutcome> {
  const listed = (await hubGet(caps.fetch, hubUrl, "/v1/leases", {
    status: "active",
    task_id: msg.ref,
  }).catch(() => null)) as { items?: ActiveLeaseRow[] } | null;
  // 遅れて届いた停止操作を、同じタスクで交代した別の担当に送らない。
  if (listed?.items && msg.created_at)
    listed.items = listed.items.filter(
      (row) => !row.acquired_at || Date.parse(row.acquired_at) <= Date.parse(msg.created_at ?? ""),
    );
  let reply: string;
  let wakeNote: string;
  if (!listed) {
    reply = "止められませんでした（Hub から稼働中の作業を引けませんでした）";
    wakeNote = "mod は止められませんでした（Hub から lease を引けず）";
  } else if ((listed.items ?? []).length === 0) {
    reply = "止める作業がありません（このタスクに稼働中の Worker はいません）";
    wakeNote = "mod が止める lease はありませんでした";
  } else {
    const results = [];
    for (const row of listed.items ?? []) results.push(await interruptLease(caps, hubUrl, row));
    const lines = results.map((r) => r.line);
    const anyOk = results.some((r) => r.ok);
    const pending = results.some((r) => r.pending);
    reply = pending
      ? `Runner に一時停止を依頼しました。停止を確認してから同じ会話で続けられます。\n${lines.join("\n")}`
      : anyOk
        ? `Worker の今の動きを止めました（作業は閉じていません）。\n${lines.join("\n")}\n何が違うかを書いてください。Conductor が Worker に伝えて続けさせます`
        : `Worker を止められませんでした。\n${lines.join("\n")}`;
    wakeNote = pending
      ? `Runner が一時停止を確認中です。${lines.join(" / ")}`
      : `mod が Worker を止めました（lease は active のまま）：${lines.join(" / ")}`;
  }
  return { reply, wakeNote };
}

export async function stopTaskWorkers(
  caps: Caps,
  hubUrl: string,
  msg: { id: string; ref: string },
) {
  const result = await interruptTaskWorkers(caps, hubUrl, msg);
  await hubPost(caps.fetch, hubUrl, "/v1/console/replies", {
    text: result.reply,
    in_reply_to: msg.id,
    finalized: true,
  }).catch(() => undefined);
  return result;
}
