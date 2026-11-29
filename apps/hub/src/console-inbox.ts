// ConsoleInbox: Console の伝言を Conductor へ即時に渡す Durable Object (CN-12)。
// 1インスタンスだけを使い、伝言の投稿で待ちを解く。状態機械は console-inbox-core.ts。
// RelayHub と同じく DurableObject 基底クラスは継承しない (vitest で解決できないため)。
import { ConsoleInboxCore } from "./console-inbox-core.js";
import type { Env } from "./env.js";

export class ConsoleInbox {
  private readonly core = new ConsoleInboxCore();

  constructor(
    private readonly ctx: unknown,
    private readonly env: Env,
  ) {
    void this.ctx;
    void this.env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const action = parts[parts.length - 1];
    if (action === "notify" && request.method === "POST") {
      return Response.json({ ok: true, woke: this.core.notify() });
    }
    if (action === "wait" && request.method === "GET") {
      const raw = Number(url.searchParams.get("timeout_ms") ?? "0");
      const timeoutMs = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
      const notified = await this.core.wait(timeoutMs);
      return Response.json({ ok: true, notified });
    }
    return Response.json(
      { error: { code: "not_found", message: "console inbox route not found", details: {} } },
      { status: 404 },
    );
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
      const res = await consoleInboxStub(env).fetch(
        new Request(`https://console-inbox/wait?timeout_ms=${timeoutMs}`),
      );
      if (!res.ok) throw new Error(`ConsoleInbox wait failed: ${res.status}`);
      const body = (await res.json()) as { notified?: boolean };
      return body.notified === true;
    },
  };
}
