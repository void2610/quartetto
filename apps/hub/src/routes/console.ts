// Conductor 用の Console 伝言の受け口 (CN-07, CN-12, CN-13, CN-15, CN-16)。
// 認証は app.ts の HUB_TOKEN ミドルウェアが行う。
import { Hono } from "hono";
import { relayPowerSend, requestConductorPower } from "../conductor-power.js";
import { consoleInboxClient } from "../console-inbox.js";
import {
  addConsoleChatMessage,
  addConsoleReply,
  finalizeConsoleReply,
  getConductorState,
  getConsoleAttachment,
  getConsoleMessage,
  getConversation,
  listConsoleMessages,
  markConsoleMessageDelivered,
  markConsoleMessageDeliveryFailed,
  pickConsoleMessage,
  putConductorState,
} from "../console-service.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";

/** ConsoleInbox が断ったときに、待ちの間に DB を見直す間隔 (ミリ秒) */
export const CONSOLE_WAIT_FALLBACK_POLL_MS = 3_000;

/** timeout_s は 1〜55 (CN-12)。無ければ 25 */
export function parseWaitTimeoutS(raw: string | null): number {
  if (raw === null || raw === "") return 25;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 55) {
    throw new ApiError("validation_failed", "timeout_s は 1〜55 の整数でなければならない", {
      timeout_s: raw,
    });
  }
  return n;
}

export function consoleRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/console/messages", async (c) => {
    const pending = new URL(c.req.url).searchParams.get("pending") === "1";
    return c.json({ items: await listConsoleMessages(c.env.DB, pending) });
  });

  // Worker を付けるタスクが人間の発言に結びつくかを mod が確かめる (human-origin)
  app.get("/console/messages/:id{con_[0-9a-f]{16}}", async (c) => {
    const message = await getConsoleMessage(c.env.DB, c.req.param("id"));
    if (!message) throw notFound("console_message");
    return c.json(message);
  });

  // CN-12: Conductor の長命の待ち受け。認証 (Bearer) は app.ts のミドルウェアを通り、
  // 接続は ConsoleInbox が Hibernation で受ける。知らせは "notify"、生存確認は ping/pong
  app.get("/console/messages/socket", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("expected websocket", 426);
    }
    if (!c.env.CONSOLE_INBOX) throw new ApiError("internal", "CONSOLE_INBOX is not configured");
    return consoleInboxClient(c.env).socket();
  });

  // CN-12 (2): 未読があればすぐ返し、無ければ ConsoleInbox で次の伝言を待ち、来た時点で返す。
  // 長命の接続へ移る前の Conductor との互換のために残す
  app.get("/console/messages/wait", async (c) => {
    const timeoutS = parseWaitTimeoutS(new URL(c.req.url).searchParams.get("timeout_s"));
    const pending = await listConsoleMessages(c.env.DB, true);
    if (pending.length > 0) return c.json({ items: pending });
    const deadline = Date.now() + timeoutS * 1000;
    if (c.env.CONSOLE_INBOX) {
      const waited = await consoleInboxClient(c.env)
        .wait(timeoutS * 1000)
        .then(
          () => true,
          () => false,
        );
      if (waited) return c.json({ items: await listConsoleMessages(c.env.DB, true) });
    }
    // ConsoleInbox が断ったとき (Durable Objects の枠切れなど) にすぐ返すと、呼ぶ側が間を置かず呼び直すので DB を見直して待つ
    const intervalMs = c.env.CONSOLE_INBOX ? CONSOLE_WAIT_FALLBACK_POLL_MS : 25;
    while (Date.now() < deadline) {
      const waitMs = Math.min(intervalMs, deadline - Date.now());
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      const items = await listConsoleMessages(c.env.DB, true);
      if (items.length > 0) return c.json({ items });
    }
    return c.json({ items: [] });
  });

  // CN-16: Conductor が chat からの人間の発言を source: "chat" で足す
  app.on("POST", ["/console/messages", "/conductor/session/input"], async (c) => {
    const body = (await c.req.json().catch(() => null)) as Parameters<
      typeof addConsoleChatMessage
    >[1];
    const message = await addConsoleChatMessage(c.env.DB, body);
    // CN-25: 伝言の変化も Console の待ち受けへ知らせる
    if (c.env.CONSOLE_INBOX) {
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    }
    return c.json(message, { status: 201 });
  });

  // Conductor の起動・終了 (Console のボタンと同じ処理。結果は中継エージェントの返事として会話に出る)
  app.post("/console/conductor/power", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { action?: unknown } | null;
    const action = body?.action;
    if (action !== "start" && action !== "stop") {
      throw new ApiError("validation_failed", 'action は "start" か "stop" です');
    }
    const send = relayPowerSend(c.env);
    if (!send) throw new ApiError("internal", "RELAY_HUB is not configured");
    const result = await requestConductorPower(c.env.DB, action, send);
    return c.json(result, { status: result.ok ? 200 : 503 });
  });

  app.post("/console/messages/:id/pick", async (c) => {
    return c.json(await pickConsoleMessage(c.env.DB, c.req.param("id")));
  });

  // mod が「Conductor の会話に入った」と確かめた時刻を記録する。Console の待ち受けを解く
  app.post("/console/messages/:id/delivered", async (c) => {
    const message = await markConsoleMessageDelivered(c.env.DB, c.req.param("id"));
    if (c.env.CONSOLE_INBOX) {
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    }
    return c.json(message);
  });

  // mod が渡し直しを諦めた伝言に失敗を記録する
  app.post("/console/messages/:id/delivery-failed", async (c) => {
    const message = await markConsoleMessageDeliveryFailed(c.env.DB, c.req.param("id"));
    if (c.env.CONSOLE_INBOX) {
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    }
    return c.json(message);
  });

  // CN-26: 添付の実体を返す (mod が pick のあとに取りに来る)
  app.on("GET", ["/console/attachments/:id", "/conductor/session/attachments/:id"], async (c) => {
    const found = await getConsoleAttachment(c.env.DB, c.req.param("id"));
    if (!found) throw notFound("console attachment");
    return c.json(found);
  });

  // CN-13 / CN-25: Conductor の返事を足す (同じ turn_id なら追記)。Console の待ち受けを解く
  app.on("POST", ["/console/replies", "/conductor/session/output"], async (c) => {
    const body = (await c.req.json().catch(() => null)) as Parameters<typeof addConsoleReply>[1];
    const reply = await addConsoleReply(c.env.DB, body);
    if (c.env.CONSOLE_INBOX) {
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    }
    return c.json(reply, { status: 201 });
  });

  // CN-25: turn.complete で返事を確定する
  app.on("POST", ["/console/replies/finalize", "/conductor/session/output/finalize"], async (c) => {
    const body = (await c.req.json().catch(() => null)) as { turn_id?: string } | null;
    if (!body?.turn_id) {
      throw new ApiError("validation_failed", "turn_id が要る", {});
    }
    return c.json(await finalizeConsoleReply(c.env.DB, body.turn_id));
  });

  // CN-15: Conductor の様子を更新する。CN-25: 変化を Console の待ち受けへ知らせる
  app.on("PUT", ["/console/conductor", "/conductor/session/state"], async (c) => {
    const body = (await c.req.json().catch(() => null)) as Parameters<typeof putConductorState>[1];
    const updated = await putConductorState(c.env.DB, body);
    if (c.env.CONSOLE_INBOX) {
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    }
    return c.json(updated);
  });

  // CN-17: 新しいセッションの最初のターンに差し込む会話と前のセッション
  app.on("GET", ["/console/conversation", "/conductor/session/history"], async (c) => {
    return c.json({
      items: await getConversation(c.env.DB, 20),
      conductor: await getConductorState(c.env.DB),
    });
  });

  return app;
}
