// SSH 中継の状態機械 (6.13, RL-01〜RL-06)。Durable Object から切り離した純粋な部分。
// エージェントへの送信と全体イベントの記録は注入された関数で行う (relay.ts が実物を渡す)。
import {
  RELAY_FRAME_CLOSE,
  RELAY_FRAME_DATA,
  RELAY_FRAME_OPEN,
  encodeRelayFrame,
  generateStreamId,
} from "@quartetto/core/pure/relay";
import { ApiError } from "./errors.js";

export const RELAY_MAX_STREAMS = 16; // 1台あたり同時 16 stream (RL-06)
export const RELAY_DOWN_BUFFER_LIMIT = 4 * 1024 * 1024; // down の未受信バッファ上限 4MiB (RL-04)
export const RELAY_IDLE_TIMEOUT_MS = 10 * 60_000; // 無通信10分で閉じる (RL-06)
export const RELAY_CLOSED_DROP_MS = 60_000; // 閉じてから60秒で破棄する (RL-06)
// つながっている間、D1 の接続の時刻を新しくし直す間隔。無通信の期限 (10分) より短くする。
// エージェントの ping は休止中の DO を起こさないので、通信が無くても時刻が古くならないよう
// alarm で確かめる
export const RELAY_STATUS_HEARTBEAT_MS = 5 * 60_000;
export const RELAY_PENDING_UP_LIMIT = 512; // 順番待ちの up チャンクの上限

/** 次の alarm の時刻を決めるための、セッション1本分の時刻 */
export interface RelayAlarmStream {
  /** 最後に通信があった時刻。開いているセッションの無通信の期限はここから数える */
  lastActivityAt: number;
  /** 閉じた時刻。開いている間は null。片付けの期限はここから数える */
  closedAt: number | null;
}

export interface RelayAlarmState {
  streams: readonly RelayAlarmStream[];
  /** 台 (エージェント) がつながっているか */
  agentConnected: boolean;
  /** D1 の接続の時刻を最後に新しくした時刻。書いたことが無ければ 0 (期限切れとしてすぐ alarm) */
  lastStatusWriteAt: number;
}

/**
 * 次に alarm を張る時刻。期限は、開いているセッションの無通信10分、閉じたセッションの
 * 片付け60秒、つながっている台の D1 の時刻の更新5分のうち最も早いもの。
 * 何もつながっていずセッションも無ければ null (alarm を張らない)。
 * 期限がすでに過ぎていればその時刻をそのまま返す (すぐ alarm が起きる)。
 */
export function nextRelayAlarmAt(state: RelayAlarmState): number | null {
  let next: number | null = null;
  const consider = (at: number) => {
    if (next === null || at < next) next = at;
  };
  for (const stream of state.streams) {
    if (stream.closedAt !== null) consider(stream.closedAt + RELAY_CLOSED_DROP_MS);
    else consider(stream.lastActivityAt + RELAY_IDLE_TIMEOUT_MS);
  }
  if (state.agentConnected) consider(state.lastStatusWriteAt + RELAY_STATUS_HEARTBEAT_MS);
  return next;
}

export interface RelayCoreDeps {
  /** エージェントの WebSocket へフレームを送る。送れたら true */
  sendToAgent: (frame: Uint8Array) => boolean;
  /** 全体イベントの記録 (relay.open / relay.close) */
  recordEvent: (type: string, payload: Record<string, unknown>) => Promise<void> | void;
  /** この RelayHub が担当するホスト名 (ssh_host) */
  host: string;
  /** セッションが閉じたときの知らせ。片付けの期限に alarm を張り直すために使う */
  onStreamClosed?: () => void;
  now?: () => number;
}

interface StreamState {
  id: string;
  nextUpSeq: number;
  /** まだエージェントへ渡していない up チャンク (seq → 中身)。順番が揃ったら流す */
  pendingUp: Map<number, Uint8Array>;
  /** down の蓄積。downBase は先頭チャンクの絶対位置 (バイト) */
  downChunks: Uint8Array[];
  downBase: number;
  downTotal: number;
  bytesUp: number;
  bytesDown: number;
  lastActivityAt: number;
  closed: boolean;
  closedAt: number | null;
  closeEventRecorded: boolean;
  downWaiters: Set<() => void>;
}

export interface DownRead {
  chunks: Uint8Array[];
  /** stream が閉じていて、これ以上データが来ない */
  closed: boolean;
}

export class RelayCore {
  private readonly deps: RelayCoreDeps;
  private readonly nowFn: () => number;
  private agentConnected = false;
  private readonly streams = new Map<string, StreamState>();

  constructor(deps: RelayCoreDeps) {
    this.deps = deps;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  get host(): string {
    return this.deps.host;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  hasStream(streamId: string): boolean {
    return this.streams.has(streamId);
  }

  isAgentConnected(): boolean {
    return this.agentConnected;
  }

  /**
   * いまのセッションと台の接続から、次の alarm の時刻を返す (nextRelayAlarmAt)。
   * agentConnected を渡すと、台の接続の有無はそちらで数える (切断の処理中など、
   * core の記録と実際の接続がずれる場面で使う)
   */
  nextAlarmAt(lastStatusWriteAt: number, agentConnected = this.agentConnected): number | null {
    return nextRelayAlarmAt({
      streams: [...this.streams.values()],
      agentConnected,
      lastStatusWriteAt,
    });
  }

  /** エージェントの WebSocket がつながった / 切れた */
  setAgentConnected(connected: boolean): void {
    this.agentConnected = connected;
    if (connected) {
      // つながり直したら、順番待ちの up を流し直す
      for (const stream of this.streams.values()) this.flushUp(stream);
    }
  }

  /** POST /relay/:host/open (RL-04) */
  async openStream(): Promise<{ stream: string }> {
    if (!this.agentConnected) {
      throw new ApiError("agent_offline", `relay agent for ${this.deps.host} is not connected`);
    }
    const openCount = [...this.streams.values()].filter((s) => !s.closed).length;
    if (openCount >= RELAY_MAX_STREAMS) {
      throw new ApiError("capacity_exceeded", `too many relay streams for ${this.deps.host}`, {
        limit: RELAY_MAX_STREAMS,
      });
    }
    const id = generateStreamId();
    const stream: StreamState = {
      id,
      nextUpSeq: 0,
      pendingUp: new Map(),
      downChunks: [],
      downBase: 0,
      downTotal: 0,
      bytesUp: 0,
      bytesDown: 0,
      lastActivityAt: this.nowFn(),
      closed: false,
      closedAt: null,
      closeEventRecorded: false,
      downWaiters: new Set(),
    };
    this.streams.set(id, stream);
    if (!this.deps.sendToAgent(encodeRelayFrame(RELAY_FRAME_OPEN, id))) {
      this.streams.delete(id);
      this.agentConnected = false;
      throw new ApiError("agent_offline", `relay agent for ${this.deps.host} went away`);
    }
    await this.deps.recordEvent("relay.open", { host: this.deps.host, stream: id });
    return { stream: id };
  }

  /**
   * POST /relay/:host/:stream/up?seq=n (RL-03)。
   * Hub は順番どおりにエージェントへ渡す。渡し済みの seq の再送は冪等に受ける。
   */
  up(streamId: string, seq: number, data: Uint8Array): { duplicate: boolean } {
    const stream = this.requireStream(streamId);
    if (stream.closed) throw new ApiError("not_found", `relay stream ${streamId} is closed`);
    if (!Number.isInteger(seq) || seq < 0) {
      throw new ApiError("validation_failed", "seq must be a non-negative integer");
    }
    if (seq < stream.nextUpSeq) return { duplicate: true };
    if (!stream.pendingUp.has(seq)) {
      if (stream.pendingUp.size >= RELAY_PENDING_UP_LIMIT) {
        throw new ApiError("capacity_exceeded", "too many out-of-order up chunks", {
          limit: RELAY_PENDING_UP_LIMIT,
        });
      }
      stream.pendingUp.set(seq, data);
    }
    stream.lastActivityAt = this.nowFn();
    this.flushUp(stream);
    return { duplicate: false };
  }

  /** エージェントから DATA フレームが来た */
  agentData(streamId: string, data: Uint8Array): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.closed || data.length === 0) return;
    stream.downChunks.push(data);
    stream.downTotal += data.length;
    stream.bytesDown += data.length;
    stream.lastActivityAt = this.nowFn();
    this.wakeDown(stream);
    // 未受信が上限を超えたら stream を閉じる (RL-04)
    if (stream.downTotal - stream.downBase > RELAY_DOWN_BUFFER_LIMIT) {
      void this.closeStream(streamId, "down_buffer_overflow").catch(() => undefined);
    }
  }

  /** エージェントから CLOSE フレームが来た (sshd 側が閉じた) */
  async agentClose(streamId: string): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    await this.markClosed(stream, "agent");
  }

  /** POST /relay/:host/:stream/close (RL-06)。閉じた stream への再送は冪等に受ける */
  async closeStream(
    streamId: string,
    reason = "client",
  ): Promise<{ bytes_up: number; bytes_down: number }> {
    const stream = this.requireStream(streamId);
    if (!stream.closed) {
      this.deps.sendToAgent(encodeRelayFrame(RELAY_FRAME_CLOSE, streamId));
      await this.markClosed(stream, reason);
    }
    return { bytes_up: stream.bytesUp, bytes_down: stream.bytesDown };
  }

  /** GET /relay/:host/:stream/down?from=N の1回分を読む。from より前の蓄積は捨てる */
  readDown(streamId: string, from: number): DownRead {
    const stream = this.requireStream(streamId);
    if (!Number.isInteger(from) || from < 0 || from > stream.downTotal) {
      throw new ApiError("validation_failed", "from is out of range");
    }
    // 受信済みとして申告された位置より前のチャンクは捨てる (未受信バッファの解放)
    let base = stream.downBase;
    while (stream.downChunks.length > 0 && from >= base + (stream.downChunks[0]?.length ?? 0)) {
      base += stream.downChunks[0]?.length ?? 0;
      stream.downChunks.shift();
    }
    stream.downBase = base;
    const chunks: Uint8Array[] = [];
    let offset = stream.downBase;
    for (const chunk of stream.downChunks) {
      const chunkEnd = offset + chunk.length;
      if (chunkEnd > from) {
        chunks.push(from > offset ? chunk.subarray(from - offset) : chunk);
      }
      offset = chunkEnd;
    }
    return { chunks, closed: stream.closed };
  }

  /** down の新しいデータか close を待つ。readDown で空だったときに使う */
  waitForDown(streamId: string): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream || stream.closed) return Promise.resolve();
    return new Promise((resolve) => {
      stream.downWaiters.add(resolve);
    });
  }

  /** down の待ちを全て起こす (ReadableStream の cancel 時など) */
  wakeDownWaiters(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (stream) this.wakeDown(stream);
  }

  /**
   * 無通信10分の stream を閉じ、閉じてから60秒過ぎた stream を破棄する (RL-06)。
   * DO の alarm から、期限の時刻に呼ばれる。
   */
  async sweep(nowMs: number): Promise<{ closedIdle: string[]; dropped: string[] }> {
    const closedIdle: string[] = [];
    const dropped: string[] = [];
    for (const stream of [...this.streams.values()]) {
      if (!stream.closed && nowMs - stream.lastActivityAt >= RELAY_IDLE_TIMEOUT_MS) {
        this.deps.sendToAgent(encodeRelayFrame(RELAY_FRAME_CLOSE, stream.id));
        await this.markClosed(stream, "idle_timeout");
        closedIdle.push(stream.id);
      }
      if (
        stream.closed &&
        stream.closedAt !== null &&
        nowMs - stream.closedAt >= RELAY_CLOSED_DROP_MS
      ) {
        this.streams.delete(stream.id);
        dropped.push(stream.id);
      }
    }
    return { closedIdle, dropped };
  }

  private requireStream(streamId: string): StreamState {
    const stream = this.streams.get(streamId);
    if (!stream) throw new ApiError("not_found", `relay stream ${streamId} not found`);
    return stream;
  }

  /** pendingUp に揃った分を seq の順にエージェントへ渡す */
  private flushUp(stream: StreamState): void {
    if (!this.agentConnected || stream.closed) return;
    for (;;) {
      const data = stream.pendingUp.get(stream.nextUpSeq);
      if (data === undefined) return;
      if (!this.deps.sendToAgent(encodeRelayFrame(RELAY_FRAME_DATA, stream.id, data))) {
        this.agentConnected = false;
        return;
      }
      stream.pendingUp.delete(stream.nextUpSeq);
      stream.nextUpSeq += 1;
      stream.bytesUp += data.length;
      stream.lastActivityAt = this.nowFn();
    }
  }

  private async markClosed(stream: StreamState, reason: string): Promise<void> {
    if (stream.closed) return;
    stream.closed = true;
    stream.closedAt = this.nowFn();
    this.wakeDown(stream);
    this.deps.onStreamClosed?.();
    if (!stream.closeEventRecorded) {
      stream.closeEventRecorded = true;
      await this.deps.recordEvent("relay.close", {
        host: this.deps.host,
        stream: stream.id,
        bytes_up: stream.bytesUp,
        bytes_down: stream.bytesDown,
        reason,
      });
    }
  }

  private wakeDown(stream: StreamState): void {
    const waiters = [...stream.downWaiters];
    stream.downWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}
