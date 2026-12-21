import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  base64ByteLength,
} from "./console-content.js";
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

// マージは人間が行うが、それは PR の欄で知らせるので作業待ちにはしない
const MERGE_ONLY_ACTION = /マージ|merge/i;

// 選ぶ・決める・可否を返すのは判断なので、作業 (waiting_on: human) ではなく判断のカードで聞く
const DECISION_REQUEST =
  /よいか|良いか|いいか|どちら|どれに|選ん|選ぶ|選択|決め|可否|返事|返答|合意|承認|判断/;

/**
 * waiting_on: human は、人間の手でしかできない作業 (ログイン・実機の操作など) を待つためのもの。
 * 判断 (選ぶ・決める・可否を返す) は判断のカード (question_to_human) で出すので、ここでは断る。
 * 理由と場所を記録し、マージ待ちは PR にまとめる。
 */
export function validateHumanAction(data: Record<string, unknown> | null | undefined): string[] {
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
      "data.why_human: 作業待ちにするなら、人間にしかできない理由を1行で書く (人がその場で通す認証、人の手でしかできない操作など)",
    ];
  }
  const where = data.human_where ?? "machine";
  if (where !== "browser" && where !== "machine") {
    return [
      'data.human_where: "browser"（ブラウザか SSH だけでできる）か "machine"（マシンの前でしかできない）を書く',
    ];
  }
  return [];
}

/** 回答は表示した選択肢の文字列で記録する。各選択肢を区別できることを確かめる。 */
export function validateHumanQuestion(input: {
  kind: string;
  content: string;
  options?: readonly string[] | null;
}): string[] {
  if (input.kind !== "question_to_human") return [];
  const choices = (input.options ?? []).map((option) => option.trim());
  if (choices.some((option) => !option) || choices.length !== new Set(choices).size)
    return ["選択肢は空欄を避け、異なる文言にしてください"];
  return [];
}
