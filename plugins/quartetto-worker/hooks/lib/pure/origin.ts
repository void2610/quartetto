// Worker の入力元を判別する。
export const HUMAN_ORIGIN_KINDS: readonly string[] = ["composer", "bridge"];

export function isHumanUtterance(originKind: string, text: string): boolean {
  return HUMAN_ORIGIN_KINDS.includes(originKind) && text.length > 0;
}
