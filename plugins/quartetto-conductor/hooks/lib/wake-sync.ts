import { hubPatch, hubPost } from "./hub-client.js";
import { notifyHumanWaits } from "./human-notify.js";
import { maybeSetupSsh } from "./ssh-setup.js";
import { state } from "./state.js";
import type { WakeContext } from "./wake-context.js";

export async function syncConductor(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, fetch, result } = ctx;
  // 人間の手の作業・判断のカードは、端末へ知らせる (夜中も止めない)
  await notifyHumanWaits(caps, hubUrl).catch(() => undefined);

  await retrySessionWrites(fetch, hubUrl, result);

  // RL-07: SSH 証明書の取り直し (前回から50分以上空いているときだけ動く)
  await maybeSetupSsh(caps, hubUrl).catch(() => undefined);
}

export async function retrySessionWrites(
  fetch: WakeContext["fetch"],
  hubUrl: string,
  result: { resent: number },
) {
  // UT-02: 積んでいた発言を再送する
  const pending = state.pendingUtterances;
  if (pending.length > 0) {
    const remaining: typeof pending = [];
    for (const utterance of pending) {
      try {
        await hubPost(fetch, hubUrl, "/v1/utterances", utterance);
        result.resent += 1;
      } catch {
        remaining.push(utterance);
      }
    }
    state.pendingUtterances = remaining;
  }

  // conductor-memory: 分類と登録の失敗の再送用の控えを再送する
  if (state.pendingHubWrites.length > 0) {
    const remainingWrites: typeof state.pendingHubWrites = [];
    for (const w of state.pendingHubWrites) {
      try {
        if (w.method === "PATCH") await hubPatch(fetch, hubUrl, w.path, w.body);
        else await hubPost(fetch, hubUrl, w.path, w.body);
        result.resent += 1;
      } catch {
        remainingWrites.push(w);
      }
    }
    state.pendingHubWrites = remainingWrites;
  }
}
