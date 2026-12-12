import { type AgendaStaleRef, staleAgendaNote } from "./agenda-stale.js";
import { hubGet, hubPost } from "./hub-client.js";
import { isOrganizerAgenda, noteConversation } from "./organizer.js";
import { state } from "./state.js";
import { type SummaryShape, statusLineText } from "./ui.js";
import {
  type UnprocessedRequest,
  findUnprocessedInstructions,
  followupContent,
  followupIsDue,
  reconciliationCutoff,
  unprocessedRequestLines,
} from "./utterances.js";
import type { WakeContext } from "./wake-context.js";

export async function monitorInstructions(ctx: WakeContext): Promise<void> {
  const { hubUrl, now, t, fetch, add } = ctx;
  // conductor-memory 4節: 未処理の依頼の照合。instruction の発言で agenda もタスクも無いものを数え、
  // followup を自動で作り直し、open な followup を起こす。
  // 照合の対象は照合を入れた時刻より後 かつ 直近24時間の発言だけ (findUnprocessedInstructions 側で絞る)。
  // 起こしは1件1行: 発言の本文の先頭80字と agenda の ID を並べ、発言と agenda で二重に出さない。
  {
    // 照合の窓より前の発言と、それを ref に持たない done の agenda は照合に効かないので引かない (D1 の読み取り行数)
    const instrOut = (await hubGet(fetch, hubUrl, "/v1/utterances", {
      classification: "instruction",
      since: new Date(reconciliationCutoff({ now })).toISOString(),
    }).catch(() => ({ items: [] as { id: string; text?: string; created_at?: string }[] }))) as {
      items?: { id: string; text?: string; created_at?: string }[];
    };
    type AgendaItem = {
      kind: string;
      ref: string | null;
      status: string;
      id: string;
      content: string;
      due_at?: string | null;
      stale_refs?: AgendaStaleRef[];
    };
    const agendaGet = (query: Record<string, string>) =>
      (
        hubGet(fetch, hubUrl, "/v1/agenda", query).catch(() => ({ items: [] })) as Promise<{
          items?: AgendaItem[];
        }>
      ).then((out) => out.items ?? []);
    const instrIds = (instrOut.items ?? []).map((u) => u.id);
    const [agendaOpen, agendaReferred] = await Promise.all([
      agendaGet({ status: "open" }),
      instrIds.length > 0 ? agendaGet({ refs: instrIds.join(",") }) : Promise.resolve([]),
    ]);
    const agendaById = new Map<string, AgendaItem>();
    for (const a of [...agendaOpen, ...agendaReferred]) agendaById.set(a.id, a);
    const agendaAll = { items: [...agendaById.values()] };
    const tasksOut = (await hubGet(fetch, hubUrl, "/v1/tasks", {}).catch(() => ({
      items: [] as { data?: Record<string, unknown> }[],
    }))) as { items?: { data?: Record<string, unknown> }[] };
    const taskUttIds = (tasksOut.items ?? [])
      .map((task) => task.data?.utterance_id)
      .filter((v): v is string => typeof v === "string");
    const instructions = instrOut.items ?? [];
    const textById = new Map(instructions.map((u) => [u.id, u.text ?? ""]));
    const missing = findUnprocessedInstructions(instructions, agendaAll.items ?? [], taskUttIds, {
      now,
    });
    const requests: UnprocessedRequest[] = [];
    // 先に open な followup を集める (agenda の ID と、ref 経由で発言の本文が分かる)
    for (const a of agendaAll.items ?? []) {
      if (a.kind !== "followup" || a.status !== "open" || !followupIsDue(a, now)) continue;
      if (isOrganizerAgenda(a)) continue;
      requests.push({
        utteranceId: a.ref,
        agendaId: a.id,
        text: (a.ref ? textById.get(a.ref) : undefined) || a.content,
        staleRefs: a.stale_refs,
      });
    }
    for (const u of missing) {
      const created = (await hubPost(fetch, hubUrl, "/v1/agenda", {
        kind: "followup",
        content: followupContent(u.text ?? ""),
        ref: u.id,
      }).catch(() => null)) as { id?: string } | null;
      requests.push({
        utteranceId: u.id,
        agendaId: typeof created?.id === "string" ? created.id : null,
        text: u.text ?? "",
      });
    }
    const lines = unprocessedRequestLines(requests);
    // lines は requests を重複除きした順と対応する。dedupe は発言単位で1つにする
    const seenKeys = new Set<string>();
    let lineIndex = 0;
    for (const r of requests) {
      const key = r.utteranceId ?? (r.agendaId ? `agenda:${r.agendaId}` : `text:${r.text}`);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const line = lines[lineIndex++];
      if (!line) continue;
      add({
        kind: "instruction",
        ref: r.agendaId ?? r.utteranceId ?? key,
        action: "open",
        category: "attention",
        text: `未処理の依頼：${line}`,
        dedupe: `instruction:${key}`,
        ...(r.agendaId ? { recheck: { check: "agenda-open", refs: [r.agendaId] } } : {}),
      });
    }
  }

  // 人間の訂正・苦情 (rule_candidate)。どう扱うかは CLAUDE.md の判断指針にある
  const rules = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
    items: [] as { id: string; kind: string; content: string; created_at?: string }[],
  }))) as { items?: { id: string; kind: string; content: string; created_at?: string }[] };
  for (const a of rules.items ?? []) {
    if (a.kind !== "rule_candidate") continue;
    const ruleAt = Date.parse(a.created_at ?? "");
    noteConversation({ ruleAt: Number.isFinite(ruleAt) ? ruleAt : t });
    add({
      kind: "rule",
      ref: a.id,
      action: "open",
      category: "attention",
      text: `人間の訂正・苦情 ${a.id}：${a.content}`,
      dedupe: `rule:${a.id}`,
      // 控えに積んだ後に閉じた訂正 (起動し直しをまたいだものを含む) は届けない
      recheck: { check: "agenda-open", refs: [a.id] },
    });
  }
}

export async function monitorAgenda(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, now, fetch, result, add, info } = ctx;
  // WK-04 (agenda の期限・pool の停止明け) と WK-06 (新しい質問の通知) は summary で見る
  const summary = (await hubGet(fetch, hubUrl, "/v1/summary").catch(
    () => null,
  )) as SummaryShape | null;
  if (summary) {
    state.summaryCache = summary as Record<string, unknown>;
    caps.uiStatus(statusLineText(summary));
    for (const due of summary.agenda?.due ?? []) {
      const note = staleAgendaNote(due.stale_refs);
      add({
        kind: "agenda",
        ref: due.id,
        action: "due",
        category: "attention",
        text: `agenda の期限が来ました: ${due.content}${note ? `\n${note}` : ""}`,
        dedupe: `agenda:${due.id}:${due.due_at}`,
        recheck: { check: "agenda-open", refs: [due.id], state: due.due_at },
      });
    }
    for (const pool of summary.pools ?? []) {
      if (pool.paused_until && pool.paused_until <= now.toISOString()) {
        // 止まった Worker は status の変化で起こすので、停止明けそのものはお知らせ
        add({
          kind: "pool",
          ref: pool.id,
          action: "resumed",
          category: "info",
          text: `pool ${pool.id} の停止が明けました`,
          dedupe: `pool:${pool.id}:${pool.paused_until}`,
        });
      }
    }
    const openQuestions = summary.agenda?.open_questions ?? 0;
    if (openQuestions > state.questionNotified) {
      // WK-06: 実物に $.ui.notify はないため toast で知らせる
      caps.uiToast("人間への新しい質問があります");
      result.notified = true;
    }
    state.questionNotified = openQuestions;
  }
}
