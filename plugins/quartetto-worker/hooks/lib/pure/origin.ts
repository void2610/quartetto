// 人間の発言の見分け (UT-01)。Conductor の発言の記録と Worker の W-05 の言いつけの口で同じ判定を使う。外部依存なし (MR-02)。

/** Conductor の Mac のローカルの Conductor (R-37) では、人間はスマホから Remote Control (bridge) で話すため composer と並べる (V-22) */
export const HUMAN_ORIGIN_KINDS: readonly string[] = ["composer", "bridge"];

/** mod が人間の口を借りて送る文 ([qt-wake] の起こし)。発言の記録と G-08 の言いつけの読みで同じ判定を使う */
export function isModText(text: string): boolean {
  return text.startsWith("[qt-wake]");
}

/** UT-01: 人間の入力で、mod が送った [qt-wake] は除く */
export function isHumanUtterance(originKind: string, text: string): boolean {
  return HUMAN_ORIGIN_KINDS.includes(originKind) && text.length > 0 && !isModText(text);
}
