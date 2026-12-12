import {
  CONSOLE_MESSAGE_ACTIONS,
  CONSOLE_MESSAGE_SOURCES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  base64ByteLength,
} from "./console-conversation.js";
import { taskHumanAction } from "./console-tasks.js";

/** agenda の options の検証 (CN-07)。文字列の配列だけを受け付ける */
export function validateAgendaOptions(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ["options: 配列でなければならない"];
  const errors: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || item.length === 0) {
      errors.push(`options[${i}]: 空でない文字列でなければならない`);
    }
  });
  return errors;
}

export function parseAgendaOptions(value: unknown): string[] {
  return validateAgendaOptions(value).length === 0 && Array.isArray(value) ? value : [];
}

/** CN-29: question_to_human の判断は選択肢が2〜4個要る。問題があれば理由を返す */
export function validateQuestionOptions(kind: unknown, options: unknown): string[] {
  if (kind !== "question_to_human") return [];
  if (!Array.isArray(options) || options.length < 2) {
    return ["options: question_to_human には選択肢が2個以上要る"];
  }
  if (options.length > 4) {
    return ["options: question_to_human の選択肢は4個まで"];
  }
  return [];
}

export function validateAttachmentInputs(attachments: unknown, errors: string[]): void {
  if (attachments === undefined) return;
  if (!Array.isArray(attachments)) {
    errors.push("$.attachments: 配列でなければならない");
    return;
  }
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE)
    errors.push(`$.attachments: ${MAX_ATTACHMENTS_PER_MESSAGE} 件まで`);
  attachments.forEach((a, i) => {
    const att = a as { mime?: unknown; data_base64?: unknown } | null;
    if (typeof att !== "object" || att === null) {
      errors.push(`$.attachments[${i}]: オブジェクトでなければならない`);
      return;
    }
    if (typeof att.mime !== "string" || !att.mime.startsWith("image/"))
      errors.push(`$.attachments[${i}].mime: image/* でなければならない`);
    if (typeof att.data_base64 !== "string" || att.data_base64.length === 0)
      errors.push(`$.attachments[${i}].data_base64: 空でない文字列でなければならない`);
    else if (base64ByteLength(att.data_base64) > MAX_ATTACHMENT_BYTES)
      errors.push(`$.attachments[${i}]: 1.5MB を超えている`);
  });
}

/** CN-06 の伝言入力の検証。問題があれば理由の配列を返す */
export function validateConsoleMessageCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (
    typeof input.action !== "string" ||
    !(CONSOLE_MESSAGE_ACTIONS as readonly string[]).includes(input.action)
  ) {
    errors.push(`$.action: ${CONSOLE_MESSAGE_ACTIONS.join(" / ")} のいずれかでなければならない`);
    return errors;
  }
  const ref = input.ref;
  if (ref !== undefined && ref !== null && (typeof ref !== "string" || ref.length === 0)) {
    errors.push("$.ref: 空でない文字列でなければならない");
  }
  const text = input.text;
  if (text !== undefined && text !== null && typeof text !== "string") {
    errors.push("$.text: 文字列でなければならない");
  }
  if (input.source !== undefined && input.source !== "console") {
    errors.push('$.source: Console からの伝言は "console" でなければならない');
  }
  // answer は agenda への回答なので ref と text が要る。note は自由な一言なので text が要る。
  // go / stop / check / retry は対象の行から送るので ref が要る。
  if (
    input.action === "answer" ||
    input.action === "go" ||
    input.action === "stop" ||
    input.action === "check" ||
    input.action === "retry"
  ) {
    if (typeof ref !== "string" || ref.length === 0)
      errors.push("$.ref: この action には ref が要る");
  }
  // CN-26: 添付は最大4枚、各1.5MBまで。大きさの最終判定は Hub が実バイトで行う
  const attachments = input.attachments;
  validateAttachmentInputs(attachments, errors);
  if (input.action === "answer") {
    if (typeof text !== "string" || text.length === 0)
      errors.push("$.text: この action には text が要る");
  }
  if (input.action === "note") {
    // CN-26: 画像だけの伝言も送れる
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if ((typeof text !== "string" || text.length === 0) && !hasAttachments)
      errors.push("$.text: この action には text が要る");
  }
  return errors;
}

const CON_ID_RE = /^con_[0-9a-f]{16}$/;

/** source の検証 (CN-18) */
export function validateConsoleMessageSource(value: unknown): string[] {
  return typeof value === "string" && (CONSOLE_MESSAGE_SOURCES as readonly string[]).includes(value)
    ? []
    : [`$.source: ${CONSOLE_MESSAGE_SOURCES.join(" / ")} のいずれかでなければならない`];
}

/** CN-13 の返事入力の検証。text は原文のまま、空でないこと */
export function validateConsoleReplyCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof input.text !== "string" || input.text.length === 0) {
    errors.push("$.text: 空でない文字列でなければならない");
  }
  if (
    input.in_reply_to !== undefined &&
    input.in_reply_to !== null &&
    (typeof input.in_reply_to !== "string" || !CON_ID_RE.test(input.in_reply_to))
  ) {
    errors.push("$.in_reply_to: con_ + 16進16桁でなければならない");
  }
  if (
    input.turn_id !== undefined &&
    input.turn_id !== null &&
    (typeof input.turn_id !== "string" || input.turn_id.length === 0)
  ) {
    errors.push("$.turn_id: 空でない文字列でなければならない");
  }
  validateAttachmentInputs(input.attachments, errors);
  return errors;
}

/** CN-16 の chat 発言入力の検証。source は chat 固定で text が要る */
export function validateConsoleChatMessageCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (input.source !== "chat") errors.push('$.source: "chat" でなければならない');
  if (typeof input.text !== "string" || input.text.length === 0) {
    errors.push("$.text: 空でない文字列でなければならない");
  }
  if (
    input.action !== undefined &&
    (typeof input.action !== "string" ||
      !(CONSOLE_MESSAGE_ACTIONS as readonly string[]).includes(input.action))
  ) {
    errors.push(`$.action: ${CONSOLE_MESSAGE_ACTIONS.join(" / ")} のいずれかでなければならない`);
  }
  if (
    input.ref !== undefined &&
    input.ref !== null &&
    (typeof input.ref !== "string" || input.ref.length === 0)
  ) {
    errors.push("$.ref: 空でない文字列でなければならない");
  }
  return errors;
}

/** CN-15 の様子の更新入力の検証 */
export function validateConductorStateUpdate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (input.state !== "working" && input.state !== "idle") {
    errors.push("$.state: working / idle のいずれかでなければならない");
  }
  for (const key of [
    "session_id",
    "turn_started_at",
    "turn_completed_at",
    "heartbeat_at",
    "usage_limit_until",
  ] as const) {
    const v = input[key];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length === 0)) {
      errors.push(`$.${key}: 空でない文字列でなければならない`);
    }
  }
  return errors;
}

// マージは人間が行うが、それは PR の欄で知らせるので作業待ちにはしない
const MERGE_ONLY_ACTION = /マージ|merge/i;

// Conductor におすすめがあるなら、人間に選ばせず自分で決めて進める
const RECOMMENDATION = /おすすめ|オススメ|推奨|recommend/i;

const RECOMMENDED_ERROR =
  "おすすめがあるものは人間に回さない。Conductor が決めて進め、報告に「こう決めた」と書く";

// 選ぶ・決める・可否を返すのは判断なので、作業 (waiting_on: human) ではなく判断のカードで聞く
const DECISION_REQUEST =
  /よいか|良いか|いいか|どちら|どれに|選ん|選ぶ|選択|決め|可否|返事|返答|合意|承認|判断/;

/**
 * waiting_on: human は、人間の手でしかできない作業 (ログイン・実機の操作など) を待つためのもの。
 * 判断 (選ぶ・決める・可否を返す) は判断のカード (question_to_human) で出すので、ここでは断る。
 * 作業待ちは人間の時間を奪う一番重い行為なので、人間にしかできない理由 (data.why_human) を求め、
 * マージ待ちとおすすめのあるものも認めない。問題があれば理由を返す
 */
export function validateHumanAction(
  data: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
): string[] {
  if (data?.waiting_on !== "human") return [];
  const action = taskHumanAction(data);
  if (!action) {
    return [
      "data.human_action: waiting_on を human にするなら、人間にしてほしい作業を1行で書く。人間の作業でなければ human にしない",
    ];
  }
  if (action.includes("\n")) return ["data.human_action: してほしい作業は1行で書く"];
  if (MERGE_ONLY_ACTION.test(action)) {
    return [
      "data.human_action: マージを待つだけのものは作業待ちにしない (マージは PR の欄で人間に知らせる)",
    ];
  }
  if (DECISION_REQUEST.test(action)) {
    return [
      "data.human_action: 選ぶ・決める・可否を返すのは判断なので作業待ちにしない。判断のカード (question_to_human) で聞く",
    ];
  }
  const why = data.why_human;
  if (typeof why !== "string" || why.trim().length === 0) {
    return [
      "data.why_human: 作業待ちにするなら、人間にしかできない理由を1行で書く (人がその場で通す認証、人の手でしかできない操作など)。書けないなら Conductor が進める",
    ];
  }
  const texts = [action, why, data.summary].filter((t): t is string => typeof t === "string");
  if (texts.some((t) => RECOMMENDATION.test(t))) return [`data: ${RECOMMENDED_ERROR}`];
  const where = data.human_where ?? "machine";
  if (where !== "browser" && where !== "machine") {
    return [
      'data.human_where: "browser"（ブラウザか SSH だけでできる）か "machine"（マシンの前でしかできない）を書く',
    ];
  }
  if (where === "machine" && !isHumanAtMachineHour(now)) {
    return [
      `data.human_where: 人間がマシンの前にいるのは日本時間 ${HUMAN_AT_MACHINE_FROM_JST_HOUR}〜24 時だけ。マシンの前の作業は人の手を使わない道を Worker に探させ、無ければ agenda の followup に due_at を ${HUMAN_AT_MACHINE_FROM_JST_HOUR} 時で置き、その時に頼む。ブラウザか SSH だけでできるなら human_where: "browser" を書く`,
    ];
  }
  return [];
}

// 人間は日中どのマシンの前にもおらず、ブラウザと SSH しか使えない (mem_e076961a796a4b4c)
export const HUMAN_AT_MACHINE_FROM_JST_HOUR = 19;

/** 日本時間で、人間にマシンの前の作業を頼める時間帯か */
export function isHumanAtMachineHour(now: Date): boolean {
  return new Date(now.getTime() + 9 * 60 * 60_000).getUTCHours() >= HUMAN_AT_MACHINE_FROM_JST_HOUR;
}

/** 判断のカード (question_to_human) も、おすすめのある問いは出させない */
export function validateHumanQuestion(input: {
  kind: string;
  content: string;
  options?: readonly string[] | null;
}): string[] {
  if (input.kind !== "question_to_human") return [];
  const texts = [input.content, ...(input.options ?? [])];
  if (texts.some((t) => RECOMMENDATION.test(t))) return [`question_to_human: ${RECOMMENDED_ERROR}`];
  return [];
}
