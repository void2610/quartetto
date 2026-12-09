// ConsoleInbox: Console の伝言を Conductor へ即時に渡す Durable Object (CN-12)。
// RelayHub と同じく DurableObject 基底クラスは継承しない (vitest で解決できないため)。
import { notifySockets, waitOnSocket } from "./console-inbox-core.js";
import type { Env } from "./env.js";

/** DurableObjectState のうち ConsoleInbox が使う部分 */
export interface ConsoleInboxState {
  acceptWebSocket: (ws: WebSocket) => void;
  getWebSockets: () => WebSocket[];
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
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const action = parts[parts.length - 1];
    if (action === "notify" && request.method === "POST") {
      return Response.json({ ok: true, woke: notifySockets(this.ctx.getWebSockets()) });
    }
    if (action === "socket" && request.method === "GET") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return Response.json(
      { error: { code: "not_found", message: "console inbox route not found", details: {} } },
      { status: 404 },
    );
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    closeQuietly(ws, code === 1005 ? 1000 : code);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    closeQuietly(ws);
  }
}

/** ConsoleInbox の stub への薄いクライアント。routes と ConsoleApi が使う */
export interface ConsoleInboxClient {
  notify(): Promise<void>;
  wait(timeoutMs: number): Promise<boolean>;
}

export function consoleInboxStub(env: Env): DurableObjectStub {
  if (!env.CONSOLE_INBOX) throw new Error("CONSOLE_INBOX is not configured");
  return env.CONSOLE_INBOX.getByName("conductor");
}

export function consoleInboxClient(env: Env): ConsoleInboxClient {
  return {
    async notify() {
      const res = await consoleInboxStub(env).fetch(
        new Request("https://console-inbox/notify", { method: "POST" }),
      );
      if (!res.ok) throw new Error(`ConsoleInbox notify failed: ${res.status}`);
    },
    async wait(timeoutMs: number) {
      if (timeoutMs <= 0) return false;
      const res = await consoleInboxStub(env).fetch(
        new Request("https://console-inbox/socket", { headers: { Upgrade: "websocket" } }),
      );
      const ws = res.webSocket;
      if (!ws) throw new Error(`ConsoleInbox socket failed: ${res.status}`);
      ws.accept();
      return waitOnSocket(ws, timeoutMs);
    },
  };
}
