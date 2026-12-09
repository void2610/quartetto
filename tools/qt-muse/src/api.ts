// 呼び出しの層: ログイン済みの画面の中で、画面と同じ認証で muse.ai の API を呼ぶ。
// DOM を操作するのは API の無い操作だけにする (FEATURES.md 参照)。
import type { Page } from "playwright-core";

export interface ApiResult {
  status: number;
  /** JSON なら解釈した値、それ以外は文字列 */
  body: unknown;
}

/** api コマンドで届くパスの形を確かめる。絶対 URL や別オリジンへの呼び出しは受けない */
export function validateApiPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`API のパスは / から始まる相対パスで指定してください: ${path}`);
  }
  let url: URL;
  try {
    url = new URL(path, "https://muse.ai");
  } catch {
    throw new Error(`API のパスを解釈できません: ${path}`);
  }
  if (url.origin !== "https://muse.ai") {
    throw new Error(`muse.ai 以外への呼び出しは受けません: ${path}`);
  }
  return path;
}

/** --body-file の中身を解釈する。JSON なら値として、それ以外は文字列として送る */
export function parseApiBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 開いている muse.ai のページの中で fetch し、画面と同じ認証 (Cookie) で API を呼ぶ。
 * 戻りは HTTP の状態と、JSON なら解釈した本文。
 */
export async function callMuseApi(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult> {
  const checked = validateApiPath(path);
  return page.evaluate(
    async (arg: { m: string; p: string; hasBody: boolean; b: unknown }) => {
      const res = await fetch(arg.p, {
        method: arg.m,
        credentials: "same-origin",
        headers: arg.hasBody ? { "content-type": "application/json" } : {},
        body: arg.hasBody ? JSON.stringify(arg.b) : undefined,
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // JSON でない本文は文字列のまま返す
      }
      return { status: res.status, body: parsed };
    },
    { m: method.toUpperCase(), p: checked, hasBody: body !== undefined, b: body ?? null },
  ) as Promise<ApiResult>;
}
