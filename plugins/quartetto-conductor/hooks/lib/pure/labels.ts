// 能力ラベルの形式と照合 (6.7 M-01)。外部依存なし (MR-02)。
import { LABEL_RE } from "./ids.js";

export function isLabel(value: string): boolean {
  return LABEL_RE.test(value);
}

/** 要求ラベル r を能力ラベル c が満たすのは c === r または c が r + ":" で始まるとき (M-01) */
export function satisfies(capability: string, requirement: string): boolean {
  return capability === requirement || capability.startsWith(`${requirement}:`);
}

/** requires のすべてを capabilities のいずれかが満たすか */
export function satisfiesAll(capabilities: string[], requires: string[]): boolean {
  return requires.every((req) => capabilities.some((cap) => satisfies(cap, req)));
}
