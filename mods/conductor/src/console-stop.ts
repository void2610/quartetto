// Console の「止める」(action: stop、ref はタスクの id)。Conductor のモデルのターンを待たず、
// mod が発言を拾った場でそのタスクの Worker の今の動きを止め (アダプターの interrupt)、結果を Console の会話に出す。
// lease は閉じない (閉じるのは qt_exec_cancel / qt_exec_close)。人間が何が違うかを書き、Conductor が Worker に伝えて続けさせる。
// lease の準備・後片付けの段 (worker-lifecycle.md) ではない: lease の状態は変えず、動いている Worker への操作だけを行う
import { adapterKindOf } from "@quartetto/core/pure/worker";
import { createAdapter } from "./adapters/registry.js";
import type { Caps } from "./caps.js";
import { fetchLeaseContext } from "./exec-tools.js";
import { hubGet, hubPost } from "./hub-client.js";
import { noteSent } from "./lease-motion.js";

interface ActiveLeaseRow {
  id: string;
  agent_id: string;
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
): Promise<{ ok: boolean; line: string }> {
  const label = `${row.id}（${row.agent_id}）`;
  try {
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
export async function stopTaskWorkers(
  caps: Caps,
  hubUrl: string,
  msg: { id: string; ref: string },
): Promise<StopOutcome> {
  const listed = (await hubGet(caps.fetch, hubUrl, "/v1/leases", {
    status: "active",
    task_id: msg.ref,
  }).catch(() => null)) as { items?: ActiveLeaseRow[] } | null;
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
    reply = anyOk
      ? `Worker の今の動きを止めました（作業は閉じていません）。\n${lines.join("\n")}\n何が違うかを書いてください。Conductor が Worker に伝えて続けさせます`
      : `Worker を止められませんでした。\n${lines.join("\n")}`;
    wakeNote = `mod が Worker を止めました（lease は active のまま）：${lines.join(" / ")}`;
  }
  // qt_console_reply と同じ口で、押した発言への返事として出す
  await hubPost(caps.fetch, hubUrl, "/v1/console/replies", {
    text: reply,
    in_reply_to: msg.id,
    finalized: true,
  }).catch(() => undefined);
  return { reply, wakeNote };
}
