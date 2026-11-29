// デプロイ直後のスモーク (本番の Console が読めるかの確かめ)。
// 2026-11-30 に snapshot が D1 の上限で 400 になり Console が読めなくなった事故を受け、
// snapshot 本体だけでなく、その中身 (会話・判断待ち) とタスク詳細まで 200 で読めるかを見る。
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

  const snapshotUrl = `${base}/api/snapshot`;
  const { check: snapCheck, text: snapText } = await get("snapshot", "/api/snapshot");
  interface SnapshotLike {
    conversation?: unknown;
    agenda?: unknown;
    tasks?: { id?: unknown }[];
  }
  let snap: SnapshotLike | null = null;
  if (snapCheck.ok) {
    try {
      snap = JSON.parse(snapText) as SnapshotLike;
    } catch {
      snap = null;
    }
  }
  // 会話と判断待ちは snapshot の中身として届く。配列で無ければ snapshot が壊れている
  for (const [name, key] of [
    ["conversation (会話)", "conversation"],
    ["agenda (判断待ち)", "agenda"],
  ] as const) {
    const value = snap?.[key];
    checks.push({
      name,
      url: snapshotUrl,
      status: snapCheck.status,
      ok: snapCheck.ok && Array.isArray(value),
      bodyHead: snapCheck.bodyHead,
      note: Array.isArray(value) ? `${value.length} 件` : "snapshot に配列がありません",
    });
  }
  // タスクの詳細 (1件): snapshot の先頭のタスクを開けるか
  const taskId = snap?.tasks?.find((t) => typeof t.id === "string")?.id;
  if (typeof taskId === "string") {
    await get("task detail (タスク詳細)", `/api/tasks/${encodeURIComponent(taskId)}`);
  } else {
    checks.push({
      name: "task detail (タスク詳細)",
      url: snapshotUrl,
      status: snapCheck.status,
      ok: false,
      bodyHead: snapCheck.bodyHead,
      note: "snapshot にタスクが無いため詳細を確かめられません",
    });
  }
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, checks, failures };
}

/** 失敗1件を通知・ログ用の1行にする (失敗した URL と応答の先頭200字) */
export function smokeFailureLine(check: SmokeCheck): string {
  const oneLine = check.bodyHead.replace(/\s+/g, " ").trim();
  return `${check.name}: ${check.url} -> ${check.status} ${oneLine}`.trim();
}
