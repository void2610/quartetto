import { adapterKindOf } from "@quartetto/core/pure/worker";
import { canInterruptRunner } from "@quartetto/core/pure/worker-target";
import { createAdapter } from "./adapters/registry.js";
import type { Caps } from "./caps.js";
import { fetchLeaseContext } from "./exec-tools.js";
import { hubGet } from "./hub-client.js";
import { noteSent } from "./lease-motion.js";

interface ActiveLeaseRow {
  id: string;
  agent_id: string;
  acquired_at?: string;
  external_ref?: Record<string, unknown>;
}

export interface StopOutcome {
  interrupt?: { request_id: string; lease_id: string; version: number };
  /** Console の会話に出した返事 */
  reply: string;
  /** Conductor を起こす文に添える1行 */
  wakeNote: string;
}

/** 1つの lease へ停止を依頼し、受付または失敗を1行で返す。 */
async function interruptLease(
  caps: Caps,
  hubUrl: string,
  row: ActiveLeaseRow,
): Promise<{ ok: boolean; interrupt?: StopOutcome["interrupt"]; line: string }> {
  const label = `${row.id}（${row.agent_id}）`;
  const request = row.external_ref?.runner_request_id;
  if (typeof request === "string") {
    const start = (await hubGet(caps.fetch, hubUrl, `/v1/starts/${request}`)) as {
      lease_id: string;
      version: number;
      kind: string;
      status: string;
      control: string | null;
    };
    if (start.lease_id !== row.id || !canInterruptRunner(start))
      return { ok: false, line: `${label}：現在の処理だけを止められません` };
    // 停止だけが先に届くと、返信の再試行で再開済みの作業を止めてしまう。
    return {
      ok: true,
      interrupt: { request_id: request, lease_id: row.id, version: start.version },
      line: `${label}：一時停止を依頼しました`,
    };
  }
  try {
    const ctx = await fetchLeaseContext(caps.fetch, hubUrl, row.id);
    const adapter = createAdapter(caps, adapterKindOf(ctx));
    if (!adapter?.interrupt) {
      return {
        ok: false,
        line: `${label}：このエージェントには今の動きだけを止める口がありません`,
      };
    }
    const stop = await adapter.interrupt(ctx);
    if (stop === "not_clicked")
      return { ok: false, line: `${label}：対象の停止ボタンを確認できず、押していません` };
    if (stop === "unconfirmed")
      return { ok: false, line: `${label}：操作の結果を確認できないため、再送していません` };
    noteSent(row.id, new Date(), { nextState: "unknown", stage: false });
    // interrupt の応答は受付。観測が更新されるまで停止完了とは扱わない。
    return { ok: true, line: `${label}：一時停止を依頼しました` };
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
  })) as { items: ActiveLeaseRow[] };
  // 遅れて届いた停止操作を、同じタスクで交代した別の担当に送らない。
  if (msg.created_at)
    listed.items = listed.items.filter(
      (row) => !row.acquired_at || Date.parse(row.acquired_at) <= Date.parse(msg.created_at ?? ""),
    );
  let reply: string;
  let wakeNote: string;
  let interrupt: StopOutcome["interrupt"];
  if (listed.items.length === 0) {
    reply = "止める作業がありません（このタスクに稼働中の Worker はいません）";
    wakeNote = "一時停止できる担当がいませんでした";
  } else {
    const results = [];
    for (const row of listed.items) results.push(await interruptLease(caps, hubUrl, row));
    const lines = results.map((r) => r.line);
    const anyOk = results.some((r) => r.ok);
    // 同一タスクで稼働できる Runner は 1 件だけ。
    interrupt = results.find((r) => r.interrupt)?.interrupt;
    reply = interrupt
      ? `Runner に一時停止を依頼しました。停止を確認してから同じ会話で続けられます。\n${lines.join("\n")}`
      : anyOk
        ? `Worker に一時停止を依頼しました（停止は未確認です。作業は閉じていません）。\n${lines.join("\n")}`
        : `Worker を止められませんでした。\n${lines.join("\n")}`;
    wakeNote = interrupt
      ? `Runner が一時停止を確認中です。${lines.join(" / ")}`
      : `${anyOk ? "Worker の一時停止を確認中です" : "Worker を一時停止できませんでした"}。${lines.join(" / ")}`;
  }
  return { reply, wakeNote, interrupt };
}
