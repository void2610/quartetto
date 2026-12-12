import type { Caps } from "./caps.js";
import { forgetViewedImagesForConsole } from "./console-images.js";
import { checkUnansweredConsole, isConsoleReplyTool } from "./console-reply-guard.js";
import { guardStats } from "./guard-stats.js";
import { type GuardContext, type ToolCallLike, checkToolCall } from "./guards.js";
import { hubPost } from "./hub-client.js";
import { checkSearchGuard } from "./search-guard.js";
import { state } from "./state.js";
import { videoGuardRefusal } from "./video-frames.js";
import { confirmByReply } from "./wake-queue.js";

export async function toolRefusal(
  caps: Caps,
  hubUrl: string,
  call: ToolCallLike,
  ctx: GuardContext,
  main: boolean,
): Promise<string | null> {
  const record = (rule: string | null) => {
    if (main) guardStats.record(call, rule);
  };
  const decision = await checkToolCall(call, ctx, record);
  if (decision.action !== "allow") return decision.reason;
  // サブエージェントの呼び出しは Conductor の返事と関係なく進むので止めない
  if (!main) return null;
  // 届いた録画を Conductor が見ないまま Worker へ返す・受け取るのを止める
  const unseenVideos = await videoGuardRefusal(caps, hubUrl, call).catch(() => null);
  if (unseenVideos) {
    record("video");
    return unseenVideos;
  }
  const { input } = call;
  if (isConsoleReplyTool(call.tool) && hubUrl) {
    const replyTo = typeof input.in_reply_to === "string" ? [input.in_reply_to] : [];
    const shown = state.unansweredConsole.items.map((m) => m.id);
    if (Array.isArray(input.image_paths)) {
      forgetViewedImagesForConsole(
        input.image_paths.filter((p): p is string => typeof p === "string"),
      );
    }
    await confirmByReply(caps, hubUrl, [...shown, ...replyTo]).catch(() => 0);
  }
  const unanswered = checkUnansweredConsole(call.tool);
  if (unanswered) {
    record("console");
    return unanswered.deny;
  }
  const search = checkSearchGuard(call.tool, input);
  if (search) {
    // 止めた跡を Hub の出来事に残す。記録に失敗しても止めることは変えない
    if (hubUrl) {
      void hubPost(caps.fetch, hubUrl, "/v1/events", {
        type: "conductor.search_denied",
        payload: { tool: call.tool, count: state.searchCalls },
      }).catch(() => undefined);
    }
    record("search");
    return search.deny;
  }
  record(null);
  return null;
}
