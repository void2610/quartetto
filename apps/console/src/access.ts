// Cloudflare Access の JWT 検証 (CN-02)。
// Cf-Access-Jwt-Assertion をチームの公開鍵 (<team domain>/cdn-cgi/access/certs) で検証し、
// 合わなければ呼び出し側が 403 を返す。鍵の取得先と検証は差し替え可能にしてテストする。

export interface AccessConfig {
  /** 例 https://<team>.cloudflareaccess.com */
  teamDomain: string;
  aud: string;
  /** テスト・ローカル用に JWKS を直接渡す。省略時は certs から取る */
  jwks?: JsonWebKeySet;
  fetchFn?: typeof fetch;
  nowSeconds?: number;
}

export interface AccessJwk extends JsonWebKey {
  kid?: string;
}

export interface JsonWebKeySet {
  keys: AccessJwk[];
}

export class AccessError extends Error {}

function base64UrlDecode(text: string): Uint8Array {
  const b64 = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  const bin = atob(b64);
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

function decodeJsonPart(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(part))) as Record<string, unknown>;
}

export async function fetchAccessJwks(
  teamDomain: string,
  fetchFn: typeof fetch = fetch,
): Promise<JsonWebKeySet> {
  const url = `${teamDomain.replace(/\/$/, "")}/cdn-cgi/access/certs`;
  const res = await fetchFn(url);
  if (!res.ok) throw new AccessError(`Access の公開鍵を取得できませんでした (${res.status})`);
  return (await res.json()) as JsonWebKeySet;
}

/** JWT を検証し、payload を返す。合わなければ AccessError */
export async function verifyAccessJwt(
  token: string | null | undefined,
  config: AccessConfig,
): Promise<Record<string, unknown>> {
  if (!token) throw new AccessError("Cf-Access-Jwt-Assertion がありません");
  if (!config.teamDomain || !config.aud) throw new AccessError("Access の設定がありません");
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("JWT の形が違います");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonPart(headerPart);
  if (header.alg !== "RS256") throw new AccessError("alg が RS256 ではありません");
  const payload = decodeJsonPart(payloadPart);
  const jwks = config.jwks ?? (await fetchAccessJwks(config.teamDomain, config.fetchFn));
  const jwk =
    jwks.keys.find((k) => k.kid === header.kid) ??
    (jwks.keys.length === 1 ? jwks.keys[0] : undefined);
  if (!jwk) throw new AccessError("kid に対応する公開鍵がありません");
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(signaturePart) as BufferSource,
    signed as BufferSource,
  );
  if (!ok) throw new AccessError("署名が合いません");
  const nowSeconds = config.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSeconds) {
    throw new AccessError("JWT の期限が切れています");
  }
  const aud = payload.aud;
  const audOk =
    typeof aud === "string" ? aud === config.aud : Array.isArray(aud) && aud.includes(config.aud);
  if (!audOk) throw new AccessError("aud が合いません");
  const iss = typeof payload.iss === "string" ? payload.iss.replace(/\/$/, "") : "";
  if (iss !== config.teamDomain.replace(/\/$/, "")) throw new AccessError("iss が合いません");
  return payload;
}
