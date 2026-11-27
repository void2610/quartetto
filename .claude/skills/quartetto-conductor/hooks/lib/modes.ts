// モードと許可 (7.3)。判定は純粋関数に寄せ、状態の読み書きは state.ts の保持を register.ts が行う。
export type Mode = "think" | "build";

/** MD-03: 許可1件。expires_at は ISO 文字列 */
export interface Grant {
  id: string;
  pattern: string;
  expires_at: string;
  once: boolean;
  created_at: string;
}

export const DEFAULT_MODE: Mode = "think";
export const DEFAULT_GRANT_MINUTES = 30;

/** MD-05: モードと許可を変えられるのは人間の入力 (origin.kind === "composer") だけ */
export function canHumanOnlyChange(originKind: string): boolean {
  return originKind === "composer";
}

/** MD-03: 許可を作る。既定の期限は 30 分 */
export function createGrant(
  pattern: string,
  now: Date,
  options: { forMinutes?: number; once?: boolean } = {},
): Grant {
  const minutes = options.forMinutes ?? DEFAULT_GRANT_MINUTES;
  return {
    id: `grt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    pattern,
    expires_at: new Date(now.getTime() + minutes * 60_000).toISOString(),
    once: options.once ?? false,
    created_at: now.toISOString(),
  };
}

export function isGrantActive(grant: Grant, now: Date): boolean {
  return new Date(grant.expires_at).getTime() > now.getTime();
}

/** パターンの照合: 完全一致、または末尾 * の前方一致 */
export function patternMatches(pattern: string, toolName: string): boolean {
  if (pattern.endsWith("*")) return toolName.startsWith(pattern.slice(0, -1));
  return pattern === toolName;
}

/** ツールに対する有効な許可を探す。期限切れは結果に含めない */
export function findGrant(grants: Grant[], toolName: string, now: Date): Grant | null {
  return grants.find((g) => isGrantActive(g, now) && patternMatches(g.pattern, toolName)) ?? null;
}

/** --once の許可を使ったあとに取り除く */
export function consumeGrant(grants: Grant[], grantId: string): Grant[] {
  return grants.filter((g) => g.id !== grantId);
}

/** 期限切れの許可を落とす */
export function pruneGrants(grants: Grant[], now: Date): Grant[] {
  return grants.filter((g) => isGrantActive(g, now));
}

/** MD-04: /qt-revoke <id|all> */
export function revokeGrants(grants: Grant[], idOrAll: string): Grant[] {
  if (idOrAll === "all") return [];
  return grants.filter((g) => g.id !== idOrAll);
}
