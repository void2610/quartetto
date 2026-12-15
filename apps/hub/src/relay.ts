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
import { RelayCore, nextRelayAlarmAt } from "./relay-core.js";
import { readRelayAgentConnected, writeRelayAgentStatus } from "./relay-status.js";

// 通信のたびに D1 へ書かないための間引き
const STATUS_WRITE_THROTTLE_MS = 60_000;
// alarm の処理で期限を解消できなかったとき (D1 へ書けないなど) の再試行までの間隔。
// 過ぎた期限のまま張り直すと alarm がすぐ起きて回り続けるため
const ALARM_RETRY_MS = 30_000;

/** DurableObjectState のうち RelayHub が使う部分 */
export interface RelayHubState {
  /** DO の名前 = 中継名。休止から起きたとき (core が無いとき) の台の特定に使う */
  id?: { name?: string };
  acceptWebSocket: (ws: WebSocket, tags?: string[]) => void;
  getWebSockets: (tag?: string) => WebSocket[];
  storage: {
    getAlarm: () => Promise<number | null>;
    setAlarm: (time: number) => Promise<void>;
    deleteAlarm: () => Promise<void>;
  };
}

export class RelayHub {
  private core: RelayCore | null = null;
  private agentSocket: WebSocket | null = null;
  private lastStatusWriteAt = 0;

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
        // 閉じたセッションの片付け (60秒) に alarm を合わせる。down の溢れで閉じる場合もここを通る
        onStreamClosed: () => {
          void this.syncAlarm().catch((err) => console.error(err));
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

  private hostName(): string | null {
    return this.core?.host ?? this.ctx.id?.name ?? null;
  }

  /** 接続の有無を D1 に書く。書けなくても中継そのものは止めない。書けたら true */
  private async writeStatus(connected: boolean): Promise<boolean> {
    const host = this.hostName();
    if (!host) return false;
    try {
      await writeRelayAgentStatus(this.env.DB, host, connected);
      this.lastStatusWriteAt = Date.now();
      return true;
    } catch (err) {
      console.error(err);
      return false;
    }
  }

  /** 通信があったことを、間引いて D1 の時刻に反映する。書いたら true */
  private async refreshStatus(): Promise<boolean> {
    if (Date.now() - this.lastStatusWriteAt < STATUS_WRITE_THROTTLE_MS) return false;
    return this.writeStatus(true);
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
      if (parts.length === 3 && parts[2] === "disconnect-device" && request.method === "POST") {
        const id = await request.text();
        if (!/^dev_[a-f0-9]{16}$/.test(id)) return new Response(null, { status: 400 });
        for (const socket of this.ctx.getWebSockets(id)) {
          socket.close(4003, "revoked");
          await this.agentGone(socket);
        }
        return Response.json({ ok: true });
      }
      // GET /relay/:host/agent: エージェントの WebSocket (認証は index.ts で済ませてから渡される)
      if (parts[2] === "agent" && request.method === "GET") {
        return await this.acceptAgent(request, core);
      }
      // GET /relay/:host/status: エージェントの接続の有無 (CN-23)。
      // 入口 (routes/relay.ts) は DO を呼ばず D1 を読む。ここに来ても同じ D1 の値を返す
      if (parts[2] === "status" && request.method === "GET") {
        return Response.json({
          agent_connected: await readRelayAgentConnected(this.env.DB, host),
        });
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
        await this.syncAlarm();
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
        await this.syncAlarm();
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

  private async acceptAgent(request: Request, core: RelayCore): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const id = request.headers.get("X-Quartetto-Device");
    // 認証後に失効し、切断の通知だけが先に届いた接続も受け付けない。
    if (
      id &&
      !(await this.env.DB.prepare(
        "SELECT 1 FROM connection_keys WHERE id=? AND device=? AND role='relay' AND revoked_at IS NULL AND redeemed_at IS NOT NULL",
      )
        .bind(id, core.host)
        .first())
    )
      return new Response(null, { status: 401 });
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
    this.ctx.acceptWebSocket(server, id ? [id] : []);
    this.agentSocket = server;
    core.setAgentConnected(true);
    await this.writeStatus(true);
    await this.syncAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptClient(request: Request, core: RelayCore): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const { stream } = await core.openStream();
    await this.syncAlarm();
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
    // D1 の時刻を新しくしたら、その分 alarm の期限も後ろへずれるので張り直す (間引きで最大1分に1回)
    const statusWrote = await this.refreshStatus();
    // 起動・終了の結果は、DO が休んで core を失っていても Console に届ける
    if (frame.type === RELAY_FRAME_REVIVE_RESULT || frame.type === RELAY_FRAME_STOP_RESULT) {
      const host = this.hostName();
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
      if (statusWrote) await this.syncAlarm();
      return;
    }
    const core = this.core;
    if (!core) {
      if (statusWrote) await this.syncAlarm();
      return;
    }
    if (frame.type === 2) core.agentData(frame.streamId, frame.payload);
    else if (frame.type === 3) await core.agentClose(frame.streamId);
    if (statusWrote || frame.type === 3) await this.syncAlarm();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.agentGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.agentGone(ws);
  }

  /** エージェントの接続が切れた。置き換えで閉じた古い接続では、新しい接続が残るので書かない */
  private async agentGone(ws: WebSocket): Promise<void> {
    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws);
    if (remaining.length > 0) {
      this.agentSocket = remaining[0] ?? null;
      return;
    }
    if (this.agentSocket !== null && ws !== this.agentSocket) return;
    this.agentSocket = null;
    this.core?.setAgentConnected(false);
    await this.writeStatus(false);
    // セッションが残っていればその期限に、無ければ alarm を消す。
    // 閉じている最中の接続が getWebSockets に残っていても、つながっているものとして数えない
    await this.syncAlarm(false).catch(() => undefined);
  }

  async alarm(): Promise<void> {
    const host = this.hostName();
    if (!host) return;
    // 休止から起きたときは core が無い。接続が残っていれば ensureCore がつながっているものにする
    const core = this.ensureCore(host);
    await core.sweep(Date.now());
    const sockets = this.ctx.getWebSockets();
    if (sockets.length > 0) {
      this.agentSocket = sockets[0] ?? null;
      core.setAgentConnected(true);
      await this.refreshStatus();
    } else {
      // 掃除の時点で接続が無い。close・error の書き込みを取りこぼしていてもここで切れているにする
      this.agentSocket = null;
      core.setAgentConnected(false);
      await this.writeStatus(false);
    }
    // 次の期限に1回だけ張る。掃除と D1 の更新で解消できなかった期限が残っていたら
    // (D1 へ書けなかったなど)、すぐ起きて回り続けないよう再試行の間隔を空ける
    await this.syncAlarm(sockets.length > 0, ALARM_RETRY_MS);
  }

  /**
   * alarm を、いまの状態から決まる次の期限 (nextRelayAlarmAt) に張り直す。
   * 期限が無ければ消す。agentConnected を渡さなければ、core の記録と残っている接続の
   * どちらかでつながっているものとして数える (送信の失敗で core の記録だけ切れている場合も、
   * D1 の時刻の更新の alarm を消さないため)。
   * minDelayMs は、期限がすでに過ぎているときに空ける間隔 (alarm の再試行用)
   */
  private async syncAlarm(agentConnected?: boolean, minDelayMs = 0): Promise<void> {
    const connected =
      agentConnected ??
      ((this.core?.isAgentConnected() ?? false) || this.ctx.getWebSockets().length > 0);
    const next = this.core
      ? this.core.nextAlarmAt(this.lastStatusWriteAt, connected)
      : nextRelayAlarmAt({
          streams: [],
          agentConnected: connected,
          lastStatusWriteAt: this.lastStatusWriteAt,
        });
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const now = Date.now();
    await this.ctx.storage.setAlarm(next <= now ? now + minDelayMs : next);
  }
}
