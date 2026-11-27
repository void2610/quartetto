// Hub への HTTP (7.4, V-02)。トークンは mod に持たず、プロキシのヘッダー注入を使う (CM-02)。
import type { Dollar } from "claude-code";

export class HubRequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface HubRequestOptions {
  body?: unknown;
  /** POST の冪等キー (TL-02)。tool_use の ID から作る */
  idempotencyKey?: string;
  query?: Record<string, string | undefined>;
}

/** Hub に届かない・応答がエラーのときは HubRequestError を投げる (TL-01) */
export async function hubRequest(
  $: Dollar,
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
  let res: Awaited<ReturnType<Dollar["http"]["fetch"]>>;
  try {
    res = await $.http.fetch(url.toString(), {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    throw new HubRequestError(0, "hub_unreachable", `Hub に接続できません: ${String(err)}`);
  }
  const parsed: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const errBody = parsed as { error?: { code?: string; message?: string } } | null;
    throw new HubRequestError(
      res.status,
      errBody?.error?.code ?? "hub_error",
      errBody?.error?.message ?? `Hub が ${res.status} を返しました`,
    );
  }
  return parsed;
}

export function hubGet(
  $: Dollar,
  baseUrl: string,
  path: string,
  query?: Record<string, string | undefined>,
) {
  return hubRequest($, baseUrl, "GET", path, { query });
}

export function hubPost(
  $: Dollar,
  baseUrl: string,
  path: string,
  body: unknown,
  idempotencyKey?: string,
) {
  return hubRequest($, baseUrl, "POST", path, { body, idempotencyKey });
}

export function hubPut($: Dollar, baseUrl: string, path: string, body: unknown) {
  return hubRequest($, baseUrl, "PUT", path, { body });
}

export function hubPatch($: Dollar, baseUrl: string, path: string, body: unknown) {
  return hubRequest($, baseUrl, "PATCH", path, { body });
}
