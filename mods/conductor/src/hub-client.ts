// Hub への HTTP (7.4, CM-02, FIX-13)。トークンは mod に持たず、プロキシの注入を受ける。
// $.http.fetch には注入されないため (V-02 確定)、curl を子プロセスで呼んで運ぶ。
import type { HubFetch, HubResponse, ProcessRun } from "./caps.js";

/** curl の制限時間 (秒) */
export const CURL_MAX_TIME_SECONDS = 30;

/** これを超える本文は引数ではなく標準入力で渡す (引数の長さの上限 E2BIG を避ける) */
export const INLINE_BODY_MAX_CHARS = 32 * 1024;

/** curl の設定ファイルの引用符つき文字列にする */
export function curlConfigQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\v/g, "\\v");
  return `"${escaped}"`;
}

/**
 * $.process.run の curl で HubFetch を作る (CM-02)。
 * -sS で静かに、ただしエラーは出し、--max-time で打ち切り、-w で状態コードを
 * 本文の後ろに改行区切りで付け、本文と状態コードを分けて読む
 */
export function createCurlHubFetch(
  run: ProcessRun,
  readToken?: () => Promise<string | null>,
): HubFetch {
  return async (url, init) => {
    const token = readToken ? await readToken() : null;
    const argv = [
      "curl",
      "-sS",
      "--max-time",
      String(init.maxTimeSeconds ?? CURL_MAX_TIME_SECONDS),
      "-w",
      "\n%{http_code}",
      "-X",
      init.method,
      url,
    ];
    for (const [name, value] of Object.entries(init.headers)) {
      argv.push("-H", `${name}: ${value}`);
    }
    // 大きい本文 (画像の base64 など) は引数に載せると E2BIG になるので、
    // curl の設定 (-K -) として標準入力から渡す
    const bigBody = init.body !== undefined && init.body.length > INLINE_BODY_MAX_CHARS;
    if (init.body !== undefined && !bigBody) argv.push("--data-binary", init.body);
    // トークンは ps に出ないよう引数に置かず、標準入力からヘッダーとして渡す (FIX-32)
    const runInit: { stdin?: string; timeoutMs?: number } = {};
    if (bigBody) {
      argv.push("-K", "-");
      let config = "";
      if (token) config += `header = ${curlConfigQuote(`Authorization: Bearer ${token}`)}\n`;
      config += `data-binary = ${curlConfigQuote(init.body as string)}\n`;
      runInit.stdin = config;
    } else if (token) {
      argv.push("-H", "@-");
      runInit.stdin = `Authorization: Bearer ${token}\n`;
    }
    // CM-02: $.process.run の既定の制限時間は30秒なので、待ち受けでは timeoutMs を長く渡す
    if (init.timeoutMs !== undefined) runInit.timeoutMs = init.timeoutMs;
    const res =
      runInit.stdin !== undefined || runInit.timeoutMs !== undefined
        ? await run(argv, runInit)
        : await run(argv);
    if (res.exitCode !== 0) {
      throw new Error(`curl が失敗しました (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    const cut = res.stdout.lastIndexOf("\n");
    const status = cut >= 0 ? Number(res.stdout.slice(cut + 1)) : Number.NaN;
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error("curl の出力から状態コードを読めませんでした");
    }
    return {
      status,
      ok: status >= 200 && status < 300,
      text: cut >= 0 ? res.stdout.slice(0, cut) : "",
    };
  };
}

export class HubRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

export interface HubRequestOptions {
  refreshConfig?: boolean;
  body?: unknown;
  /** POST の冪等キー (TL-02)。tool_use の ID から作る */
  idempotencyKey?: string;
  query?: Record<string, string | undefined>;
  /** CN-12 / CM-02: curl の --max-time (秒) */
  maxTimeSeconds?: number;
  /** CM-02: $.process.run の制限時間 (ms) */
  timeoutMs?: number;
}

/**
 * 設定に当たる口の期限付きキャッシュ。見張りが約26秒ごとに同じ設定を取り直すため、
 * 口と期限の表を持つこの層でだけ控え、呼び元ごとにキャッシュを書かない。
 * 作業の状態を読む口 (tasks・leases・console など) は表に入れない。
 */
const CONFIG_CACHE_TTL_MS: readonly { pattern: RegExp; ttlMs: number }[] = [
  { pattern: /^\/v1\/(?:projects|agents|providers)\/[^/]+$/, ttlMs: 5 * 60_000 },
  { pattern: /^\/v1\/providers$/, ttlMs: 5 * 60_000 },
  { pattern: /^\/v1\/hosts\/[^/]+$/, ttlMs: 60_000 },
];

interface ConfigCacheEntry {
  baseUrl: string;
  path: string;
  expiresAt: number;
  value: unknown;
}

/** mod のプロセス内で共有する控え (caps は呼び出しごとに作り直されるため fetch には紐づけない) */
const configCache = new Map<string, ConfigCacheEntry>();

/** 設定への書き込みの世代。書き込みをまたいだ読みの結果は、古い値の恐れがあるため控えない */
let configWriteGeneration = 0;

function configCacheTtlMs(path: string): number | null {
  return CONFIG_CACHE_TTL_MS.find((row) => row.pattern.test(path))?.ttlMs ?? null;
}

function configCacheKey(
  baseUrl: string,
  path: string,
  query: Record<string, string | undefined> | undefined,
): string {
  const params = Object.entries(query ?? {})
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${baseUrl}\n${path}${params ? `?${params}` : ""}`;
}

/** 控えは JSON の複製で持ち、呼び元の書き換えで汚れないようにする */
function cloneJson(value: unknown): unknown {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as unknown);
}

/** 書いた口と、その親・子に当たる控えを捨てる (例: PUT /v1/agents/:id で一覧も捨てる) */
function invalidateConfigCache(baseUrl: string, path: string): void {
  if (/^\/v1\/(?:projects|agents|providers|hosts|pools)(?:\/|$)/.test(path)) {
    configWriteGeneration += 1;
  }
  for (const [key, entry] of configCache) {
    if (entry.baseUrl !== baseUrl) continue;
    if (
      entry.path === path ||
      path.startsWith(`${entry.path}/`) ||
      entry.path.startsWith(`${path}/`)
    ) {
      configCache.delete(key);
    }
  }
}

/** 試験で新しいプロセスの状態に戻すための控えの消去 */
export function clearHubConfigCache(): void {
  configCache.clear();
  configWriteGeneration += 1;
}

/** Hub に届かない・応答がエラーのときは HubRequestError を投げる (TL-01) */
export async function hubRequest(
  fetch: HubFetch,
  baseUrl: string,
  method: string,
  path: string,
  options: HubRequestOptions = {},
): Promise<unknown> {
  const ttlMs = method === "GET" ? configCacheTtlMs(path) : null;
  if (ttlMs !== null) {
    const key = configCacheKey(baseUrl, path, options.query);
    const hit = configCache.get(key);
    if (!options.refreshConfig && hit && hit.expiresAt > Date.now()) return cloneJson(hit.value);
    // 失敗は控えず、次の読みで取り直す
    const generation = configWriteGeneration;
    const value = await hubRequestOnce(fetch, baseUrl, method, path, options);
    if (generation === configWriteGeneration) {
      configCache.set(key, {
        baseUrl,
        path,
        expiresAt: Date.now() + ttlMs,
        value: cloneJson(value),
      });
    }
    return value;
  }
  if (method !== "GET") {
    try {
      return await hubRequestOnce(fetch, baseUrl, method, path, options);
    } finally {
      // 同じ mod の書き込み (qt_project_put・qt_agent_put・qt_pool_put など) の後は取り直す
      invalidateConfigCache(baseUrl, path);
    }
  }
  return hubRequestOnce(fetch, baseUrl, method, path, options);
}

async function hubRequestOnce(
  fetch: HubFetch,
  baseUrl: string,
  method: string,
  path: string,
  options: HubRequestOptions = {},
): Promise<unknown> {
  const url = new URL(path, baseUrl);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  let res: HubResponse;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      maxTimeSeconds: options.maxTimeSeconds,
      timeoutMs: options.timeoutMs,
    });
  } catch (err) {
    throw new HubRequestError(0, "hub_unreachable", `Hub に接続できません: ${String(err)}`);
  }
  let parsed: unknown = null;
  try {
    parsed = res.text ? JSON.parse(res.text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const errBody = parsed as {
      error?: {
        code?: string;
        message?: string;
        details?: { issues?: { path?: unknown[]; message?: string }[] } & Record<string, unknown>;
      };
    } | null;
    // 検査の失敗は issues に項目と理由があり、これを落とすと Conductor が直し方を推し量って何度も送り直す
    const issues = (errBody?.error?.details?.issues ?? [])
      .filter((i) => i.message)
      .map((i) => `${(i.path ?? []).join(".") || "(本文)"}: ${i.message}`);
    const message = errBody?.error?.message ?? `Hub が ${res.status} を返しました`;
    const { issues: _issues, ...details } = errBody?.error?.details ?? {};
    throw new HubRequestError(
      res.status,
      errBody?.error?.code ?? "hub_error",
      issues.length > 0 ? `${message} (${issues.join("; ")})` : message,
      Object.keys(details).length > 0 ? details : undefined,
    );
  }
  return parsed;
}

export function hubGet(
  fetch: HubFetch,
  baseUrl: string,
  path: string,
  query?: Record<string, string | undefined>,
  options: Pick<HubRequestOptions, "maxTimeSeconds" | "timeoutMs" | "refreshConfig"> = {},
) {
  return hubRequest(fetch, baseUrl, "GET", path, { query, ...options });
}

export function hubPost(
  fetch: HubFetch,
  baseUrl: string,
  path: string,
  body: unknown,
  idempotencyKey?: string,
) {
  return hubRequest(fetch, baseUrl, "POST", path, { body, idempotencyKey });
}

export function hubPut(fetch: HubFetch, baseUrl: string, path: string, body: unknown) {
  return hubRequest(fetch, baseUrl, "PUT", path, { body });
}

export function hubPatch(fetch: HubFetch, baseUrl: string, path: string, body: unknown) {
  return hubRequest(fetch, baseUrl, "PATCH", path, { body });
}
