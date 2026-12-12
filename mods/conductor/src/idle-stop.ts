// 動いている Worker も「あなた待ち」も無いまま Conductor がターンを終えるのを、1回だけ差し戻す関門。
// text-ask.ts と同じくターンの終わり (turn.complete) の段で判定し、要対応として起こしに積む。
// おすすめのある決めはその案で進め、人間に選んでもらうものは判断のカードで出す (CLAUDE.md)。
import type { Caps } from "./caps.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";
import { enqueue } from "./wake-queue.js";

export const IDLE_STOP_TEXT =
  "動いている Worker も『あなた待ち』も無いまま止まろうとしています。おすすめのある決めはその案で Worker を動かし、人間に選んでもらう必要があるなら判断のカードを出してください。本当に残りが無いなら、そのことを書いてもう一度終えてください。";

export type IdleStopResult = "bounced" | "passed" | "skipped";

/** 人間の新しい発言が来たら、次に止まろうとしたとき再び差し戻せるようにする */
export function resetIdleStopBounce(): void {
  state.idleStopBounced = false;
}

interface IdleCounts {
  leases: number;
  questions: number;
  humanTasks: number;
}

/**
 * Hub の3つの数を引く。どれか読めなければ null (差し戻さずに通す)。
 * 既存の口だけを使う: leases は status=active に leases_active、agenda は status=open に
 * agenda_open_list、tasks は status=waiting に tasks_status の索引が効く。
 * 読む行数は active な lease 1行まで、開いた agenda 全部、waiting のタスク最大500行。
 */
async function fetchIdleCounts(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
): Promise<IdleCounts | null> {
  const [leases, agenda, tasks] = await Promise.all([
    hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active", limit: "1" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/tasks", { status: "waiting", limit: "500" }).catch(() => null),
  ]);
  if (!leases || !agenda || !tasks) return null;
  const leaseItems = (leases as { items?: unknown[] }).items;
  const agendaItems = (agenda as { items?: { kind?: string }[] }).items;
  const taskItems = (tasks as { items?: { data?: Record<string, unknown> | null }[] }).items;
  if (!Array.isArray(leaseItems) || !Array.isArray(agendaItems) || !Array.isArray(taskItems)) {
    return null;
  }
  return {
    leases: leaseItems.length,
    questions: agendaItems.filter((a) => a.kind === "question_to_human").length,
    humanTasks: taskItems.filter((t) => t.data?.waiting_on === "human").length,
  };
}

/**
 * ターンの終わりの判定。3つとも0なら1回だけ差し戻し (要対応として積む)、
 * 同じ止まりの2回目以降は通す。どれか1つでもあれば差し戻さず、控えを戻す。
 * 差し戻しと通しは Hub の出来事に残す。記録に失敗しても判定は変えない。
 */
export async function checkIdleStop(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
  turnId: string | undefined,
  now: number = Date.now(),
): Promise<IdleStopResult> {
  const counts = await fetchIdleCounts(caps, hubUrl);
  if (!counts) return "skipped";
  if (counts.leases > 0 || counts.questions > 0 || counts.humanTasks > 0) {
    resetIdleStopBounce();
    return "passed";
  }
  if (state.idleStopBounced) {
    await hubPost(caps.fetch, hubUrl, "/v1/events", {
      type: "conductor.idle_stop_passed",
      payload: { ...counts, turn_id: turnId ?? null },
    }).catch(() => undefined);
    return "passed";
  }
  state.idleStopBounced = true;
  enqueue(
    {
      kind: "conductor",
      ref: "idle-stop",
      action: "ask",
      category: "attention",
      text: IDLE_STOP_TEXT,
      dedupe: `idle-stop:${turnId ?? now}`,
    },
    now,
  );
  await hubPost(caps.fetch, hubUrl, "/v1/events", {
    type: "conductor.idle_stop_bounced",
    payload: { ...counts, turn_id: turnId ?? null },
  }).catch(() => undefined);
  return "bounced";
}
