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
    "",
    text,
  ].join("\n");
}

export interface UtteranceRef {
  session_id: string;
  text: string;
}

/** UT-01 / UT-02: 原文のまま送る。届かなければ状態に積む */
export async function recordUtterance(
  fetch: HubFetch,
  hubUrl: string,
  utterance: UtteranceRef,
): Promise<string | null> {
  try {
    const out = (await hubPost(fetch, hubUrl, "/v1/utterances", utterance)) as { id?: string };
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
  const result = parseClassification(raw);
  await hubPatch(fetch, hubUrl, `/v1/utterances/${utteranceId}`, {
    classification: result.classification,
  }).catch(() => undefined);
  if (result.classification === "decision" || result.classification === "preference") {
    // UT-04: source は user、quote は原文、content は1文の要約
    await hubPost(fetch, hubUrl, "/v1/memories", {
      scope: "global",
      kind: result.classification,
      content: result.summary || text,
      source: "user",
      quote: text,
      utterance_id: utteranceId,
    }).catch(() => undefined);
  } else if (result.classification === "correction") {
    // UT-05: 記憶としては書かず、agenda に rule_candidate として登録する (R-12)
    await hubPost(fetch, hubUrl, "/v1/agenda", {
      kind: "rule_candidate",
      content: result.summary || text,
      ref: utteranceId,
    }).catch(() => undefined);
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
