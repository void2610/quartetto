// デプロイ直後のスモーク (本番の Console が読めるかの確かめ)。
// 状態の応答だけでなく、その中身 (マシン・AI・利用枠) まで読めるかを見る。
// fetch は差し替え可能にしてテストする (実物は tools/console-smoke が wrangler dev 経由で渡す)。
export interface SmokeCheck {
  name: string;
  url: string;
  /** HTTP の状態。届かなかったときは 0 */
  status: number;
  ok: boolean;
  /** 応答の先頭200字 (落ちたときに通知へ載せる) */
  bodyHead: string;
  note?: string;
}

export interface SmokeResult {
  ok: boolean;
  checks: SmokeCheck[];
  failures: SmokeCheck[];
}

type FetchFn = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ status: number; text: () => Promise<string> }>;

const head = (text: string): string => text.slice(0, 200);

export async function runConsoleSmoke(opts: {
  baseUrl: string;
  fetchFn: FetchFn;
  headers?: Record<string, string>;
}): Promise<SmokeResult> {
  const base = opts.baseUrl.replace(/\/$/, "");
  const checks: SmokeCheck[] = [];
  const get = async (name: string, path: string): Promise<{ check: SmokeCheck; text: string }> => {
    const url = `${base}${path}`;
    try {
      const res = await opts.fetchFn(url, { headers: opts.headers });
      const text = await res.text();
      const check: SmokeCheck = {
        name,
        url,
        status: res.status,
        ok: res.status === 200,
        bodyHead: head(text),
      };
      checks.push(check);
      return { check, text };
    } catch (err) {
      const check: SmokeCheck = {
        name,
        url,
        status: 0,
        ok: false,
        bodyHead: head(err instanceof Error ? err.message : String(err)),
      };
      checks.push(check);
      return { check, text: "" };
    }
  };

  const { check: read, text } = await get("status", "/api/status");
  let status: Record<string, unknown> | null = null;
  if (read.ok) {
    try {
      status = JSON.parse(text) as Record<string, unknown>;
    } catch {
      status = null;
    }
  }
  const part = (name: string, ok: boolean, note: string) =>
    checks.push({
      name,
      url: read.url,
      status: read.status,
      ok: read.ok && ok,
      bodyHead: read.bodyHead,
      note,
    });
  // 初期状態でも、それぞれ空の配列で届く
  for (const [name, key] of [
    ["machines (マシン)", "machines"],
    ["agents (AI)", "agents"],
    ["pools (利用枠)", "pools"],
    ["providers (提供先)", "providers"],
    ["projects (プロジェクト)", "projects"],
  ] as const) {
    const value = status?.[key];
    part(
      name,
      Array.isArray(value),
      Array.isArray(value) ? `${value.length} 件` : "応答に配列がありません",
    );
  }
  const version = (status?.service as { version?: unknown } | undefined)?.version;
  part("service (Hub の版)", typeof version === "string", String(version ?? "版がありません"));
  await get("refusals (始められなかった依頼)", "/api/refusals");
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, checks, failures };
}

/** 失敗1件を通知・ログ用の1行にする (失敗した URL と応答の先頭200字) */
export function smokeFailureLine(check: SmokeCheck): string {
  const oneLine = check.bodyHead.replace(/\s+/g, " ").trim();
  return `${check.name}: ${check.url} -> ${check.status} ${oneLine}`.trim();
}
