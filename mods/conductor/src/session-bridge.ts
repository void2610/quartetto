import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import type { Caps } from "./caps.js";
import { noticeStaleHumans } from "./console-stale.js";
import { updateConductorState } from "./console-sync.js";
import { refreshContextCache } from "./context.js";
import { consoleSocketUrl, listen } from "./notification-socket.js";
import { receiveInbox } from "./session-inbox.js";
import { state } from "./state.js";
import { refreshSummaryUi } from "./ui.js";
import { poolUsageEntry, restoreClaudeUsage } from "./usage-store.js";
import { armFlush, confirmWake } from "./wake-queue.js";
import { wakeOnSessionStart } from "./wake-resume.js";
import { retrySessionWrites } from "./wake-sync.js";

async function refreshSession(caps: Caps, hubUrl: string) {
  poolUsageEntry(CLAUDE_USAGE_POOL_ID).loaded = false;
  await restoreClaudeUsage(caps, hubUrl);
  await Promise.allSettled([
    updateConductorState(caps.fetch, hubUrl, {
      state: state.conductorWorking ? "working" : "idle",
    }),
    retrySessionWrites(caps.fetch, hubUrl, { resent: 0 }),
    refreshContextCache(caps.fetch, hubUrl),
    refreshSummaryUi(caps.fetch, hubUrl, caps.uiStatus),
  ]);
}

export function startSessionBridge(caps: Caps, hubUrl: string) {
  let initial = true;
  let refreshed = Date.now();
  let failed = false;
  const receive = async () => {
    await receiveInbox(caps, hubUrl);
    if (initial) {
      initial = false;
      await wakeOnSessionStart(caps, hubUrl);
    }
    await confirmWake(caps, hubUrl);
    await noticeStaleHumans(caps, hubUrl);
    armFlush(caps, hubUrl);
    const now = Date.now();
    if (now - refreshed >= 120000 || now < refreshed) {
      refreshed = now;
      await refreshSession(caps, hubUrl);
    }
    failed = false;
  };
  const pulse = () => {
    void receive().catch(() => {
      if (!failed)
        caps.uiLog(
          "Quartetto の通知に接続できません。Hub への接続とほかのセッションの起動状態を確認してください",
        );
      failed = true;
    });
  };
  pulse();
  // WebSocket が切れていても配信担当を更新し、接続の途切れた間の通知を取得する。
  caps.clockEvery(30000, pulse);
  void listen(caps, hubUrl, { url: consoleSocketUrl(hubUrl, "conductor/inbox"), receive }).catch(
    () => undefined,
  );
}
