// GitHub App の JWT (RS256) と API 呼び出し (GH-06, PJ-01)。
// 秘密鍵は GitHub が渡す PKCS#1 の PEM。WebCrypto の importKey は PKCS#8 しか
// 受け付けないため、PKCS#8 に包み直してから読み込む。
import type { Env } from "./env.js";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const GITHUB_API = "https://api.github.com";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
  return der;
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

/** PKCS#1 の DER を PKCS#8 の DER に包む (RSA 秘密鍵の AlgorithmIdentifier 付き) */
export function wrapPkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  // PrivateKeyInfo ::= SEQUENCE { version(0), algorithm (rsaEncryption, NULL), OCTET STRING pkcs1 }
  const algorithm = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ];
  const octetString = [0x04, ...derLength(pkcs1.length), ...pkcs1];
  const body = [0x02, 0x01, 0x00, ...algorithm, ...octetString];
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

/** App の JWT を作る。iss = App ID、寿命は 9 分 (上限 10 分) */
export async function createAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec: number,
): Promise<string> {
  const der = pemToDer(privateKeyPem);
  const pkcs8 = privateKeyPem.includes("BEGIN RSA PRIVATE KEY") ? wrapPkcs1ToPkcs8(der) : der;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const header = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ iss: appId, iat: nowSec - 60, exp: nowSec + 540 })),
  );
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export type AppConfig = { appId: string; privateKey: string } | null;

export function appConfig(env: Env): AppConfig {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  return { appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY };
}

async function appFetch(
  config: NonNullable<AppConfig>,
  fetchFn: FetchFn,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const jwt = await createAppJwt(config.appId, config.privateKey, Math.floor(Date.now() / 1000));
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${jwt}`);
  headers.set("Accept", "application/vnd.github+json");
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  // GitHub の API は User-Agent の無い要求を拒むが、Workers の fetch は付けない
  headers.set("User-Agent", "quartetto-hub");
  return fetchFn(`${GITHUB_API}${path}`, { ...init, headers });
}

export interface CheckSuiteSummary {
  status: string | null;
  conclusion: string | null;
  latest_check_runs_count?: number;
}

/** installation のトークンを取る。読めないときは null */
async function installationToken(
  config: NonNullable<AppConfig>,
  fetchFn: FetchFn,
  installationId: number,
): Promise<string | null> {
  const tokenRes = await appFetch(
    config,
    fetchFn,
    `/app/installations/${installationId}/access_tokens`,
    { method: "POST" },
  );
  if (!tokenRes.ok) return null;
  const { token } = (await tokenRes.json()) as { token?: string };
  return token ?? null;
}

function installationHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "quartetto-hub",
  };
}

/** コミットの check suite をすべて読む (installation のトークンで)。App が未設定・読めないときは null */
export async function fetchCommitCheckSuites(
  env: Env,
  fetchFn: FetchFn,
  repo: string,
  sha: string,
  installationId: number,
): Promise<CheckSuiteSummary[] | null> {
  const config = appConfig(env);
  if (!config) return null;
  const token = await installationToken(config, fetchFn, installationId);
  if (!token) return null;
  const [owner, name] = repo.split("/");
  const res = await fetchFn(
    `${GITHUB_API}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}/commits/${encodeURIComponent(sha)}/check-suites?per_page=100`,
    { headers: installationHeaders(token) },
  );
  if (!res.ok) return null;
  const body = (await res.json()) as { check_suites?: CheckSuiteSummary[] };
  return body.check_suites ?? null;
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  output: { title: string | null; summary: string | null; text: string | null };
}

/** suite の check run をすべて読む (installation のトークンで)。App が未設定・読めないときは null */
export async function fetchSuiteCheckRuns(
  env: Env,
  fetchFn: FetchFn,
  repo: string,
  suiteId: number,
  installationId: number,
): Promise<CheckRunSummary[] | null> {
  const config = appConfig(env);
  if (!config) return null;
  try {
    const token = await installationToken(config, fetchFn, installationId);
    if (!token) return null;
    const [owner, name] = repo.split("/");
    const res = await fetchFn(
      `${GITHUB_API}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}/check-suites/${suiteId}/check-runs?per_page=100`,
      { headers: installationHeaders(token) },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { check_runs?: CheckRunSummary[] };
    return body.check_runs ?? null;
  } catch {
    return null;
  }
}

/** PJ-01: リポジトリに App がインストールされているか。未設定なら "not_configured" */
export async function checkAppInstallation(
  env: Env,
  fetchFn: FetchFn,
  repo: string,
): Promise<"installed" | "not_installed" | "not_configured"> {
  const config = appConfig(env);
  if (!config) return "not_configured";
  const [owner, name] = repo.split("/");
  const res = await appFetch(
    config,
    fetchFn,
    `/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}/installation`,
  );
  if (res.status === 200) return "installed";
  if (res.status === 404) return "not_installed";
  return "not_installed";
}

interface HookDelivery {
  id: number;
  guid: string;
  status?: string;
  redelivery?: boolean;
}

/** GH-06: 失敗した配信を再送する。すでに処理した配信 (guid が表にある) は再送しない */
export async function redeliverFailedDeliveries(
  env: Env,
  fetchFn: FetchFn,
  limit = 10,
): Promise<{ checked: number; redelivered: number }> {
  const config = appConfig(env);
  if (!config) return { checked: 0, redelivered: 0 };
  const res = await appFetch(config, fetchFn, "/app/hook/deliveries?per_page=100");
  if (!res.ok) return { checked: 0, redelivered: 0 };
  const deliveries = (await res.json()) as HookDelivery[];
  let redelivered = 0;
  for (const delivery of deliveries) {
    if (redelivered >= limit) break;
    const failed = delivery.status === "failed" || delivery.status === "failure";
    if (!failed) continue;
    const seen = await env.DB.prepare(
      "SELECT delivery_id FROM github_deliveries WHERE delivery_id = ?",
    )
      .bind(delivery.guid)
      .first();
    if (seen) continue;
    const attempt = await appFetch(
      config,
      fetchFn,
      `/app/hook/deliveries/${delivery.id}/attempts`,
      { method: "POST" },
    );
    if (attempt.ok || attempt.status === 202) redelivered += 1;
  }
  return { checked: deliveries.length, redelivered };
}

/** GitHub の PR の、突き合わせに要る分だけの写し */
export interface PullSummary {
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  title: string;
  head_sha: string;
  url: string;
}

/**
 * 同じリポジトリの PR を、installation のトークンで取り直す。
 * 呼び出しは installation の照会・トークン・PR ごとの1回。App が未設定・読めないときは null、
 * PR が読めない (404 など) ものは結果に含めない
 */
export async function fetchPullRequests(
  env: Env,
  fetchFn: FetchFn,
  repo: string,
  numbers: readonly number[],
): Promise<Map<number, PullSummary> | null> {
  const config = appConfig(env);
  if (!config) return null;
  const [owner, name] = repo.split("/");
  const base = `/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}`;
  const instRes = await appFetch(config, fetchFn, `${base}/installation`);
  if (!instRes.ok) return null;
  const { id } = (await instRes.json()) as { id?: number };
  if (typeof id !== "number") return null;
  const tokenRes = await appFetch(config, fetchFn, `/app/installations/${id}/access_tokens`, {
    method: "POST",
  });
  if (!tokenRes.ok) return null;
  const { token } = (await tokenRes.json()) as { token?: string };
  if (!token) return null;
  const out = new Map<number, PullSummary>();
  for (const number of numbers) {
    const res = await fetchFn(`${GITHUB_API}${base}/pulls/${number}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "quartetto-hub",
      },
    });
    if (!res.ok) continue;
    const pr = (await res.json()) as {
      state?: string;
      merged?: boolean;
      draft?: boolean;
      title?: string;
      html_url?: string;
      head?: { sha?: string };
    };
    out.set(number, {
      state: pr.state === "closed" ? "closed" : "open",
      merged: pr.merged === true,
      draft: pr.draft === true,
      title: pr.title ?? "",
      head_sha: pr.head?.sha ?? "",
      url: pr.html_url ?? "",
    });
  }
  return out;
}
