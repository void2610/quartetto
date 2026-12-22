import { setTimeout as delay } from "node:timers/promises";

export class HubNotPublished extends Error {}

const WAIT_MS = 120_000;
let deadline: number | null = null;

/** Hub の API は必ず JSON を返す。HTML の 404 と 1104 は、Worker が行き渡る前に Cloudflare が返す画面 */
async function unpublished(res: Response): Promise<boolean> {
  if (!res.headers.get("content-type")?.startsWith("text/html")) return false;
  return res.status === 404 || (res.status === 500 && (await res.clone().text()).includes("1104"));
}

/** 配信した直後の workers.dev は、正常な応答に Cloudflare の画面が混ざるので、その間だけ待って送り直す */
export async function hubFetch(
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs = 15_000,
  sleep: (ms: number) => Promise<unknown> = delay,
): Promise<Response> {
  while (true) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!(await unpublished(res))) return res;
    if (deadline === null) {
      deadline = Date.now() + WAIT_MS;
      console.error("Hub が公開されるのを待っています (最長2分)");
    }
    if (Date.now() >= deadline)
      throw new HubNotPublished(
        "Hub が公開されていません。hub_url を確かめ、未配信なら quartetto deploy hub を実行してください",
      );
    await sleep(2000);
  }
}
