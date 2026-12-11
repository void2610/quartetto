// RelayHub: Mac ごとに1インスタンスの Durable Object (6.13, H-10)。
// 状態機械は relay-core.ts の RelayCore に閉じ、ここは WebSocket と HTTP の薄いアダプタ。
// 中継は暗号化された SSH の中身を読まない (H-10)。
// 注: DurableObject 基底クラスは継承せず、(ctx, env) で構築される素のクラスにする。
// 基底クラスの import (cloudflare:workers) は Node 上の vitest で解決できないため。
import {
  RELAY_FRAME_REVIVE,
  RELAY_FRAME_REVIVE_RESULT,
  RELAY_FRAME_STOP,
  RELAY_FRAME_STOP_RESULT,
  decodePowerResult,
  decodeRelayFrame,
  encodeRelayFrame,
  generateStreamId,
} from "@quartetto/core/pure/relay";
import { reviveResultText, stopResultText } from "./conductor-power.js";
import { addConsoleReply } from "./console-service.js";
import { addEvent } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";
import { type ClientSocketLike, bridgeClientSocket } from "./relay-client-socket.js";
import { RelayCore } from "./relay-core.js";

const SWEEP_INTERVAL_MS = 30_000;

/** DurableObjectState のうち RelayHub が使う部分 */
export interface RelayHubState {
  acceptWebSocket: (ws: WebSocket) => void;
  getWebSockets: () => WebSocket[];
  storage: {
    getAlarm: () => Promise<number | null>;
    setAlarm: (time: number) => Promise<void>;
  };
}

export class RelayHub {
  private core: RelayCore | null = null;
  private agentSocket: WebSocket | null = null;

  constructor(
    private readonly ctx: RelayHubState,
    private readonly env: Env,
  ) {}

  /** ホスト名は URL の /relay/:host/... から取る (DO の名前 = ssh_host) */
  private ensureCore(host: string): RelayCore {
    if (!this.core) {
      this.core = new RelayCore({
        host,
        sendToAgent: (frame) => this.sendToAgent(frame),
        recordEvent: async (type, payload) => {
          await addEvent(this.env.DB, {}, type, payload);
        },
      });
      const existing = this.ctx.getWebSockets()[0];
      if (existing) {
        this.agentSocket = existing;
        this.core.setAgentConnected(true);
      }
    }
    return this.core;
  }

  private sendToAgent(frame: Uint8Array): boolean {
    const ws = this.agentSocket ?? this.ctx.getWebSockets()[0] ?? null;
    if (!ws) return false;
    try {
      ws.send(frame);
      this.agentSocket = ws;
      return true;
    } catch {
      return false;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Worker が /v1/relay/... のまま転送してくるため、先頭の "v1" を読み飛ばす
    const segments = url.pathname.split("/").filter(Boolean);
    const parts = segments[0] === "v1" ? segments.slice(1) : segments; // ["relay", host, ...]
    const host = parts[1] ?? "";
    const core = this.ensureCore(host);
    try {
      // GET /relay/:host/agent: エージェントの WebSocket (認証は index.ts で済ませてから渡される)
      if (parts[2] === "agent" && request.method === "GET") {
        return this.acceptAgent(request, core);
      }
      // GET /relay/:host/status: エージェントの接続の有無 (CN-23)
      if (parts[2] === "status" && request.method === "GET") {
        return Response.json({ agent_connected: core.isAgentConnected() });
      }
      // POST /relay/:host/revive・stop: その Mac の Conductor の起動・終了をエージェントに頼む。結果は Console の返事に出す
      if ((parts[2] === "revive" || parts[2] === "stop") && request.method === "POST") {
        const requestId = generateStreamId();
        const type = parts[2] === "revive" ? RELAY_FRAME_REVIVE : RELAY_FRAME_STOP;
        const sent = core.isAgentConnected() && this.sendToAgent(encodeRelayFrame(type, requestId));
        return Response.json({ sent, request_id: requestId });
      }
      // GET /relay/:host/ws: open・up・down・close を 1 本の WebSocket にまとめる
      if (parts[2] === "ws" && request.method === "GET") {
        return await this.acceptClient(request, core);
      }
      // POST /relay/:host/open
      if (parts[2] === "open" && request.method === "POST") {
        const { stream } = await core.openStream();
        await this.ensureAlarm();
        return Response.json({ stream });
      }
      const streamId = parts[2] ?? "";
      const action = parts[3];
      // POST /relay/:host/:stream/up?seq=n
      if (action === "up" && request.method === "POST") {
        const seq = Number(url.searchParams.get("seq") ?? "");
        const data = new Uint8Array(await request.arrayBuffer());
        const result = core.up(streamId, seq, data);
        return Response.json({ ok: true, duplicate: result.duplicate });
      }
      // GET /relay/:host/:stream/down?from=N
      if (action === "down" && request.method === "GET") {
        const from = Number(url.searchParams.get("from") ?? "0");
        return this.downResponse(core, streamId, from);
      }
      // POST /relay/:host/:stream/close
      if (action === "close" && request.method === "POST") {
        const counts = await core.closeStream(streamId);
        return Response.json({ ok: true, ...counts });
      }
      throw new ApiError("not_found", "relay route not found");
    } catch (err) {
      if (err instanceof ApiError) return Response.json(err.toBody(), { status: err.status });
      console.error(err);
      return Response.json(
        { error: { code: "internal", message: "internal error", details: {} } },
        { status: 500 },
      );
    }
  }

  private acceptAgent(request: Request, core: RelayCore): Response {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    // 既存のエージェント接続は置き換える (RL-04: WebSocket は1本)
    const old = this.ctx.getWebSockets()[0];
    if (old && old !== server) {
      try {
        old.close(1012, "replaced");
      } catch {
        // 閉じ損ねは無視する
      }
    }
    this.ctx.acceptWebSocket(server);
    this.agentSocket = server;
    core.setAgentConnected(true);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptClient(request: Request, core: RelayCore): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const { stream } = await core.openStream();
    await this.ensureAlarm();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    // acceptWebSocket (休止の API) に渡すとエージェントの接続と区別できず、休止で stream の状態も消えるので accept で受ける
    server.accept();
    void bridgeClientSocket(core, stream, server as unknown as ClientSocketLike);
    return new Response(null, { status: 101, webSocket: client });
  }

  private downResponse(core: RelayCore, streamId: string, from: number): Response {
    let offset = from;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        while (!cancelled) {
          let read: ReturnType<RelayCore["readDown"]>;
          try {
            read = core.readDown(streamId, offset);
          } catch {
            controller.close();
            return;
          }
          if (read.chunks.length > 0) {
            for (const chunk of read.chunks) {
              controller.enqueue(chunk);
              offset += chunk.length;
            }
            return;
          }
          if (read.closed) {
            controller.close();
            return;
          }
          await core.waitForDown(streamId);
        }
      },
      cancel: () => {
        cancelled = true;
        core.wakeDownWaiters(streamId);
      },
    });
    return new Response(body, {
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
    });
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    if (typeof message === "string") return; // フレームはバイナリだけ (RL-01)
    const frame = decodeRelayFrame(new Uint8Array(message));
    if (!frame) return;
    if (ws !== this.agentSocket && ws !== this.ctx.getWebSockets()[0]) return;
    // 起動・終了の結果は、DO が休んで core を失っていても Console に届ける
    if (frame.type === RELAY_FRAME_REVIVE_RESULT || frame.type === RELAY_FRAME_STOP_RESULT) {
      const host = this.core?.host ?? null;
      const revive = frame.type === RELAY_FRAME_REVIVE_RESULT;
      const result = decodePowerResult(frame.payload) ?? {
        ok: false,
        lines: ["結果を読めませんでした"],
      };
      await addEvent(
        this.env.DB,
        {},
        revive ? "conductor.revive_result" : "conductor.stop_result",
        {
          host,
          request_id: frame.streamId,
          ...result,
        },
      );
      await addConsoleReply(this.env.DB, {
        text: revive ? reviveResultText(host, result) : stopResultText(host, result),
        finalized: true,
      });
      return;
    }
    const core = this.core;
    if (!core) return;
    if (frame.type === 2) core.agentData(frame.streamId, frame.payload);
    else if (frame.type === 3) await core.agentClose(frame.streamId);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    if (ws === this.agentSocket) {
      this.agentSocket = null;
      this.core?.setAgentConnected(false);
    }
  }

  async alarm(): Promise<void> {
    if (!this.core) return;
    await this.core.sweep(Date.now());
    if (this.core.streamCount > 0) await this.ensureAlarm();
  }

  private async ensureAlarm(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
  }
}
