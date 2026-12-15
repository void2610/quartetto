// ConsoleInbox: Console の伝言を Conductor へ即時に渡す Durable Object (CN-12)。
// RelayHub と同じく DurableObject 基底クラスは継承しない (vitest で解決できないため)。
import { PING_MESSAGE, PONG_MESSAGE, notifySockets, waitOnSocket } from "./console-inbox-core.js";
import type { Env } from "./env.js";

/** DurableObjectState のうち ConsoleInbox が使う部分 */
export interface ConsoleInboxState {
  acceptWebSocket: (ws: WebSocket, tags?: string[]) => void;
  getWebSockets: (tag?: string) => WebSocket[];
  setWebSocketAutoResponse: (pair: WebSocketRequestResponsePair) => void;
}

function closeQuietly(ws: WebSocket, code = 1000): void {
  try {
    ws.close(code, "closed");
  } catch {
    // 既に閉じている
  }
}

export class ConsoleInbox {
  constructor(
    private readonly ctx: ConsoleInboxState,
    private readonly env: Env,
  ) {
    void this.env;
    // 生存確認の ping/pong は自動応答に寄せ、ping で DO を起こさない。
    // 接続は acceptWebSocket (Hibernation) で受け、待ち受けの間 DO は休止する
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_MESSAGE, PONG_MESSAGE));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const action = parts[parts.length - 1];
    if ((action === "notify" || action === "notify-view") && request.method === "POST") {
      const sockets =
        action === "notify-view" ? this.ctx.getWebSockets("view") : this.ctx.getWebSockets();
      return Response.json({ ok: true, woke: notifySockets(sockets) });
    }
    if (action === "socket" && request.method === "GET") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, url.searchParams.has("view") ? ["view"] : []);
      return new Response(null, { status: 101, webSocket: client });
    }
    return Response.json(
      { error: { code: "not_found", message: "console inbox route not found", details: {} } },
      { status: 404 },
    );
  }

  async webSocketMessage(_ws: WebSocket, _message: ArrayBuffer | string): Promise<void> {
    // ping は自動応答で返るのでここへは来ない。ほかの文は受け付けない
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    closeQuietly(ws, code === 1005 ? 1000 : code);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    closeQuietly(ws);
  }
}

// 進捗の変更だけで Conductor の受信処理まで起こさない。
export async function notifyConsoleView(env: Pick<Env, "CONSOLE_INBOX">) {
  if (!env.CONSOLE_INBOX) return;
  await consoleInboxStub(env)
    .fetch(new Request("https://console-inbox/notify-view", { method: "POST" }))
    .catch(() => undefined);
}

/** ConsoleInbox の stub への薄いクライアント。routes と ConsoleApi が使う */
export interface ConsoleInboxClient {
  notify(): Promise<void>;
  wait(timeoutMs: number, audience?: "view"): Promise<boolean>;
  /** Conductor の長命の接続を DO へ渡す。閉じるのは Conductor 側の都合だけ */
  socket(): Promise<Response>;
}

type Channel = "conductor" | "notifications";
export function consoleInboxStub(
  env: Pick<Env, "CONSOLE_INBOX">,
  channel: Channel = "conductor",
): DurableObjectStub {
  if (!env.CONSOLE_INBOX) throw new Error("CONSOLE_INBOX is not configured");
  return env.CONSOLE_INBOX.getByName(channel);
}

export function consoleInboxClient(
  env: Pick<Env, "CONSOLE_INBOX">,
  channel: Channel = "conductor",
): ConsoleInboxClient {
  return {
    async notify() {
      const res = await consoleInboxStub(env, channel).fetch(
        new Request("https://console-inbox/notify", { method: "POST" }),
      );
      if (!res.ok) throw new Error(`ConsoleInbox notify failed: ${res.status}`);
    },
    async wait(timeoutMs: number, audience?: "view") {
      if (timeoutMs <= 0) return false;
      const res = await consoleInboxStub(env, channel).fetch(
        new Request(
          audience === "view"
            ? "https://console-inbox/socket?view"
            : "https://console-inbox/socket",
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const ws = res.webSocket;
      if (!ws) throw new Error(`ConsoleInbox socket failed: ${res.status}`);
      ws.accept();
      return waitOnSocket(ws, timeoutMs);
    },
    async socket() {
      return consoleInboxStub(env, channel).fetch(
        new Request("https://console-inbox/socket", { headers: { Upgrade: "websocket" } }),
      );
    },
  };
}
