// 許可 (7.3, MD-01〜MD-06)。モードは廃止し、人間が打つコマンドも置かない (FIX-23, R-34)。
// 許可は Conductor が qt_authorize で取り、mod は引用が実在する人間の発言かを機械で確かめる。

export type Scope = "write" | "push_deploy" | "external";

export const SCOPES: readonly Scope[] = ["write", "push_deploy", "external"];

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (SCOPES as readonly string[]).includes(value);
}

export interface Authorization {
  id: string;
  scope: Scope;
  quote: string;
  utterance_id: string;
  /** 作成から30分後 (MD-03) */
  expires_at: string;
  created_at: string;
}

/** このセッションで prompt.submit で受けた人間の発言 (MD-03 の照合用) */
export interface HumanUtterance {
  id: string;
  text: string;
  at: string;
}

export const AUTHORIZATION_TTL_MS = 30 * 60_000;
/** 引用元の発言は受けてから60分以内 (MD-03) */
export const QUOTE_MAX_AGE_MS = 60 * 60_000;
/** 引用は人間の発言の原文の一部10文字以上 (MD-02) */
export const QUOTE_MIN_LENGTH = 10;

/** mac01 のローカルの Conductor (R-37) では、人間はスマホから Remote Control (bridge) で話すため composer と並べる (V-22) */
export const HUMAN_ORIGIN_KINDS: readonly string[] = ["composer", "bridge"];

/** UT-01 と同じ判定: 人間の入力で、mod が送った [qt-wake] は除く */
export function isHumanUtterance(originKind: string, text: string): boolean {
  return (
    HUMAN_ORIGIN_KINDS.includes(originKind) && text.length > 0 && !text.startsWith("[qt-wake]")
  );
}

export function createAuthorization(
  scope: Scope,
  quote: string,
  utteranceId: string,
  now: Date,
  ttlMs: number = AUTHORIZATION_TTL_MS,
): Authorization {
  return {
    id: `auth_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    scope,
    quote,
    utterance_id: utteranceId,
    expires_at: new Date(now.getTime() + ttlMs).toISOString(),
    created_at: now.toISOString(),
  };
}

export function isAuthorizationActive(auth: Authorization, now: Date): boolean {
  return Date.parse(auth.expires_at) > now.getTime();
}

export function findAuthorization(
  auths: Authorization[],
  scope: Scope,
  now: Date,
): Authorization | null {
  return auths.find((a) => a.scope === scope && isAuthorizationActive(a, now)) ?? null;
}

export function pruneAuthorizations(auths: Authorization[], now: Date): Authorization[] {
  return auths.filter((a) => isAuthorizationActive(a, now));
}

/** id の許可、または "all" で全部を取り消す (MD-04) */
export function revokeAuthorizations(auths: Authorization[], idOrAll: string): Authorization[] {
  if (idOrAll === "all") return [];
  return auths.filter((a) => a.id !== idOrAll);
}

export type QuoteVerdict = { ok: true; utterance: HumanUtterance } | { ok: false; reason: string };

/** MD-03: 引用が実在する人間の発言の部分文字列で、60分以内であることを確かめる */
export function validateQuote(
  utterances: HumanUtterance[],
  quote: string,
  now: Date,
): QuoteVerdict {
  if (quote.length < QUOTE_MIN_LENGTH) {
    return { ok: false, reason: `引用は${QUOTE_MIN_LENGTH}文字以上必要です (MD-02)` };
  }
  const matches = utterances.filter((u) => u.text.includes(quote));
  if (matches.length === 0) {
    return {
      ok: false,
      reason: "このセッションで受けた人間の発言に、その引用が見つかりません (MD-03)",
    };
  }
  const fresh = matches
    .filter((u) => {
      const at = Date.parse(u.at);
      return at <= now.getTime() && now.getTime() - at <= QUOTE_MAX_AGE_MS;
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (fresh.length === 0) {
    return { ok: false, reason: "引用元の発言が60分より前です (MD-03)" };
  }
  return { ok: true, utterance: fresh[0] as HumanUtterance };
}
