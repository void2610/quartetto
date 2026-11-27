// 文脈の差し込み (7.5)。session.start で /v1/context を取得してキャッシュし、
// prompt.context はキャッシュを返す (CX-02)。フックの時間予算のため取得は非同期。
import type { HttpFetch } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";

export const CONTEXT_SECTION_NAME = "quartetto-context";
export const HUB_UNREACHABLE_TEXT = "Hub に接続できない。状態は未取得";

/** CX-02 / CX-04: 取得してキャッシュする。届かなければその旨をキャッシュする */
export async function refreshContextCache(fetch: HttpFetch, hubUrl: string): Promise<void> {
  try {
    const out = (await hubGet(fetch, hubUrl, "/v1/context")) as { text?: string };
    state.contextCache = {
      text: typeof out?.text === "string" ? out.text : "",
      fetched_at: new Date().toISOString(),
    };
  } catch {
    // CX-04: 古いキャッシュを最新のように見せない
    state.contextCache = { text: HUB_UNREACHABLE_TEXT, fetched_at: new Date().toISOString() };
  }
}

/** CX-01: 文脈として差し込む本文 */
export function contextSectionText(): string {
  return state.contextCache?.text ?? HUB_UNREACHABLE_TEXT;
}
