// 発言の記録と分類 (7.6)。記録は非同期で、発言の送信は妨げない (UT-01)。
import type { HubFetch, ModelComplete } from "./caps.js";
import { hubPatch, hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** mac01 のローカルの Conductor (R-37) では、人間はスマホから Remote Control (bridge) で話すため composer と並べる (V-22) */
export const HUMAN_ORIGIN_KINDS: readonly string[] = ["composer", "bridge"];

/** UT-01: 人間の入力で、mod が送った [qt-wake] は除く */
export function isHumanUtterance(originKind: string, text: string): boolean {
  return (
    HUMAN_ORIGIN_KINDS.includes(originKind) && text.length > 0 && !text.startsWith("[qt-wake]")
  );
}

export const CLASSIFICATIONS = [
  "decision",
  "preference",
  "correction",
  "instruction",
  "other",
] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

export interface ClassificationResult {
  classification: Classification;
  summary: string;
}

/** UT-03: モデルの出力は JSON に限定し、解析できなければ other */
export function parseClassification(text: string): ClassificationResult {
  try {
    const parsed = JSON.parse(text) as { classification?: unknown; summary?: unknown };
    if (
      typeof parsed.classification === "string" &&
      (CLASSIFICATIONS as readonly string[]).includes(parsed.classification) &&
      typeof parsed.summary === "string"
    ) {
      return {
        classification: parsed.classification as Classification,
        summary: parsed.summary,
      };
    }
  } catch {
    // 解析できなければ other
  }
  return { classification: "other", summary: "" };
}

export function classificationPrompt(text: string): string {
  return [
    "次の人間の発言を decision / preference / correction / instruction / other のいずれかに分類し、",
    'JSON だけを返してください。形式: {"classification": "...", "summary": "1文の要約"}',
    "ただし次は instruction にしないでください (other にしてください): 短い叱責だけの発言、URL だけの発言、<artifact-view-context で始まる発言、承認の一言だけの発言 (「やれ」「はい」など)。",
    "",
    text,
  ].join("\n");
}

/** 発言の本文を1行の先頭表示にする (改行を潰し、先頭 max 字まで) */
export function utteranceExcerpt(text: string, max = 80): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

const APPROVAL_ONLY_WORDS: ReadonlySet<string> = new Set([
  "やれ",
  "はい",
  "うん",
  "了解",
  "ok",
  "OK",
  "オーケー",
]);

const SHORT_SCOLDING_PATTERN =
  /(答えろ|返事しろ|返事|聞いてる|聞け|おい|なにしてる|何してる|ふざけるな|いい加減)/;

/**
 * instruction にしてはいけない発言か (2026-12-02 の照合事故の再発防止)。
 * 短い叱責・URL だけ・<artifact-view-context で始まるもの・承認の一言は、
 * モデルが instruction と返しても機械側で落とす。
 */
export function isInstructionExcluded(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("<artifact-view-context")) return true;
  if (/^https?:\/\/\S+$/.test(t)) return true;
  const stripped = t.replace(/[。．.！!？?、\s]+$/u, "").trim();
  if (APPROVAL_ONLY_WORDS.has(stripped)) return true;
  if (stripped.length <= 12 && SHORT_SCOLDING_PATTERN.test(stripped)) return true;
  return false;
}

/** followup の本文: 発言の本文を必ず含め、要約があれば後ろに添える */
export function followupContent(text: string, summary?: string): string {
  return summary && summary !== text ? `${text}（要約: ${summary}）` : text;
}

export interface UtteranceRef {
  session_id: string;
  text: string;
  /** Console の発言から入れたときの元の発言 (console_messages の id) */
  console_message_id?: string;
}

/** Console の発言のうち、人間が言葉で伝えるもの (端末の発言と同じ分類にかける) */
export const CONSOLE_UTTERANCE_ACTIONS: readonly string[] = ["note", "go"];

/** Console の発言を utterances の1行にする。対象外なら null */
export function consoleUtterance(msg: {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
}): UtteranceRef | null {
  if (!CONSOLE_UTTERANCE_ACTIONS.includes(msg.action)) return null;
  const text = msg.text?.trim() ? msg.text : [msg.action, msg.ref ?? ""].join(" ").trim();
  if (!text) return null;
  return { session_id: "console", text, console_message_id: msg.id };
}

/** conductor-memory 4節: 再送用の控えに積む */
export function queuePendingHubWrite(
  method: "POST" | "PATCH",
  path: string,
  body: Record<string, unknown>,
): void {
  state.pendingHubWrites = [...state.pendingHubWrites, { method, path, body }];
}

export interface InstructionLike {
  id: string;
  text?: string;
  created_at?: string;
}
export interface AgendaLike {
  kind: string;
  ref: string | null;
  status: string;
}

/** 照合 (05f595b) を入れた時刻。これより前の発言は照合しない */
export const RECONCILIATION_INTRODUCED_AT = "2026-12-02T21:49:45+09:00";
/** 照合の対象にする直近の窓 */
export const RECONCILIATION_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ReconciliationOptions {
  now?: Date | number;
  introducedAt?: string | Date | number;
  windowMs?: number;
}

/** 照合の下限: 照合を入れた時刻と、now から windowMs 前のうち新しい方 */
export function reconciliationCutoff(options: ReconciliationOptions = {}): number {
  const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
  const introducedMs = options.introducedAt
    ? new Date(options.introducedAt).getTime()
    : Date.parse(RECONCILIATION_INTRODUCED_AT);
  const windowMs = options.windowMs ?? RECONCILIATION_WINDOW_MS;
  return Math.max(introducedMs, nowMs - windowMs);
}

/**
 * 見回りの照合: instruction と分類された発言のうち、対応する agenda (ref 一致) もタスク (utterance_id 一致) も無いもの。
 * 対象は照合を入れた時刻より後 かつ 直近24時間の発言だけ (古い発言をさかのぼって拾わない)。
 * 時刻が分からない発言と、instruction にしない種類の発言も対象外。
 */
export function findUnprocessedInstructions<T extends InstructionLike>(
  instructions: readonly T[],
  agenda: readonly AgendaLike[],
  taskUtteranceIds: readonly string[],
  options: ReconciliationOptions = {},
): T[] {
  const agendaRefs = new Set(agenda.map((a) => a.ref).filter((r): r is string => !!r));
  const taskRefs = new Set(taskUtteranceIds);
  const cutoff = reconciliationCutoff(options);
  return instructions.filter((u) => {
    if (agendaRefs.has(u.id) || taskRefs.has(u.id)) return false;
    if (u.text !== undefined && isInstructionExcluded(u.text)) return false;
    const at = u.created_at ? Date.parse(u.created_at) : Number.NaN;
    if (!Number.isFinite(at) || at < cutoff) return false;
    return true;
  });
}

export interface UnprocessedRequest {
  /** 発言の ID (agenda の ref と同じものは同じ依頼として数える) */
  utteranceId?: string | null;
  agendaId?: string | null;
  text: string;
}

/** 期日が先の followup はまだ起こさない。人間の都合で時刻を決めた頼み (夜に win01 で、など) を早く出さないため */
export function followupIsDue(a: { due_at?: string | null }, now: Date | number): boolean {
  if (!a.due_at) return true;
  const t = Date.parse(a.due_at);
  return !Number.isFinite(t) || t <= (typeof now === "number" ? now : now.getTime());
}

/**
 * 起こし用: 未処理の依頼を1件1行にする。
 * 行は発言の本文の先頭80字と agenda の ID を並べ、同じ依頼 (発言 ID が同じ) は二重に出さない。
 */
export function unprocessedRequestLines(requests: readonly UnprocessedRequest[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of requests) {
    const key = r.utteranceId ?? (r.agendaId ? `agenda:${r.agendaId}` : `text:${r.text}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const excerpt = utteranceExcerpt(r.text, 80);
    lines.push(r.agendaId ? `${excerpt}（agenda ${r.agendaId}）` : excerpt);
  }
  return lines;
}

/** UT-01 / UT-02: 原文のまま送る。届かなければ状態に積む */
export async function recordUtterance(
  fetch: HubFetch,
  hubUrl: string,
  utterance: UtteranceRef,
): Promise<string | null> {
  try {
    const out = (await hubPost(fetch, hubUrl, "/v1/utterances", utterance)) as {
      id?: string;
      duplicate?: boolean;
    };
    // 既に入っている Console の発言は分類済みか分類中なので、もう一度分類しない
    if (out?.duplicate) return null;
    return typeof out?.id === "string" ? out.id : null;
  } catch {
    state.pendingUtterances = [...state.pendingUtterances, utterance];
    return null;
  }
}

/** UT-03〜UT-05: 分類して保存し、種類に応じて memories / agenda へ登録する */
export async function classifyAndStore(
  fetch: HubFetch,
  modelComplete: ModelComplete,
  model: string,
  hubUrl: string,
  utteranceId: string,
  text: string,
): Promise<ClassificationResult> {
  const raw = await modelComplete({
    model,
    prompt: classificationPrompt(text),
  });
  const parsed = parseClassification(raw);
  // 叱責・URLだけ・artifact-view-context・承認の一言は、モデルが instruction と返しても other に落とす
  const result: ClassificationResult =
    parsed.classification === "instruction" && isInstructionExcluded(text)
      ? { classification: "other", summary: parsed.summary }
      : parsed;
  const patchBody = { classification: result.classification };
  await hubPatch(fetch, hubUrl, `/v1/utterances/${utteranceId}`, patchBody).catch(() => {
    queuePendingHubWrite("PATCH", `/v1/utterances/${utteranceId}`, patchBody);
  });
  if (result.classification === "decision" || result.classification === "preference") {
    // UT-04: source は user、quote は原文、content は1文の要約。出所の種別は human
    const body = {
      scope: "global",
      kind: result.classification,
      content: result.summary || text,
      source: "user",
      source_kind: "human",
      quote: text,
      utterance_id: utteranceId,
    };
    await hubPost(fetch, hubUrl, "/v1/memories", body).catch(() => {
      queuePendingHubWrite("POST", "/v1/memories", body);
    });
  } else if (result.classification === "correction") {
    // UT-05: 記憶としては書かず、agenda に rule_candidate として登録する (R-12)
    const body = { kind: "rule_candidate", content: result.summary || text, ref: utteranceId };
    await hubPost(fetch, hubUrl, "/v1/agenda", body).catch(() => {
      queuePendingHubWrite("POST", "/v1/agenda", body);
    });
  } else if (result.classification === "instruction") {
    // conductor-memory 4節: 依頼は agenda の followup を自動で作り、未処理として残す。
    // 本文には要約だけでなく発言の本文そのものを入れる (起こしで中身が分かるように)
    const body = {
      kind: "followup",
      content: followupContent(text, result.summary),
      ref: utteranceId,
    };
    await hubPost(fetch, hubUrl, "/v1/agenda", body).catch(() => {
      queuePendingHubWrite("POST", "/v1/agenda", body);
    });
  }
  return result;
}

/** UT-01: 記録と分類を非同期に流す。発言の送信は妨げない */
export function recordUtteranceAsync(
  fetch: HubFetch,
  modelComplete: ModelComplete,
  model: string,
  hubUrl: string,
  utterance: UtteranceRef,
): void {
  void (async () => {
    const id = await recordUtterance(fetch, hubUrl, utterance);
    if (id)
      await classifyAndStore(fetch, modelComplete, model, hubUrl, id, utterance.text).catch(
        () => undefined,
      );
  })();
}
