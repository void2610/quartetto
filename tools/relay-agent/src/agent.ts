// 中継エージェントの芯 (6.13, RL-01, RL-02)。
// Hub からのフレームを受け、stream ごとに sshd への TCP 接続へつなぐ。
// 接続先は注入された factory が決める (cli.ts が 127.0.0.1:22 に固定する。KEY-03)。
import {
  type PowerResult,
  RELAY_FRAME_CLOSE,
  RELAY_FRAME_DATA,
  RELAY_FRAME_OPEN,
  RELAY_FRAME_REVIVE,
  RELAY_FRAME_REVIVE_RESULT,
  RELAY_FRAME_STOP,
  RELAY_FRAME_STOP_RESULT,
  decodeRelayFrame,
  encodePowerResult,
  encodeRelayFrame,
} from "@quartetto/core/pure/relay";

/** sshd への接続のうち、エージェントが必要とする部分 */
export interface TcpSocketLike {
  write: (data: Uint8Array) => void;
  end: () => void;
  onData: (cb: (data: Uint8Array) => void) => void;
  onClose: (cb: () => void) => void;
}

export interface RelayAgentDeps {
  /** Hub へフレームを送る (WebSocket の send) */
  send: (frame: Uint8Array) => void;
  /** sshd への新しい接続を作る。宛先は factory 側で 127.0.0.1:22 に固定される */
  connectTcp: () => TcpSocketLike;
  /** その Mac の Conductor を起こし直す。渡されなければ起こし直しの頼みを断る */
  revive?: () => Promise<PowerResult>;
  /** その Mac の Conductor を見張りごと下ろす。渡されなければ終了の頼みを断る */
  stop?: () => Promise<PowerResult>;
}

export class RelayAgent {
  private readonly sockets = new Map<string, TcpSocketLike>();

  constructor(private readonly deps: RelayAgentDeps) {}

  get openStreams(): number {
    return this.sockets.size;
  }

  handleFrame(frame: Uint8Array): void {
    const decoded = decodeRelayFrame(frame);
    if (!decoded) return;
    const { type, streamId, payload } = decoded;
    if (type === RELAY_FRAME_REVIVE) {
      void this.runPower(streamId, RELAY_FRAME_REVIVE_RESULT, this.deps.revive, "起こし直し");
      return;
    }
    if (type === RELAY_FRAME_STOP) {
      void this.runPower(streamId, RELAY_FRAME_STOP_RESULT, this.deps.stop, "終了");
      return;
    }
    if (type === RELAY_FRAME_OPEN) {
      if (this.sockets.has(streamId)) return;
      const socket = this.deps.connectTcp();
      this.sockets.set(streamId, socket);
      socket.onData((data) => {
        this.deps.send(encodeRelayFrame(RELAY_FRAME_DATA, streamId, data));
      });
      socket.onClose(() => {
        if (this.sockets.delete(streamId)) {
          this.deps.send(encodeRelayFrame(RELAY_FRAME_CLOSE, streamId));
        }
      });
      return;
    }
    if (type === RELAY_FRAME_DATA) {
      this.sockets.get(streamId)?.write(payload);
      return;
    }
    if (type === RELAY_FRAME_CLOSE) {
      const socket = this.sockets.get(streamId);
      if (socket) {
        this.sockets.delete(streamId);
        socket.end();
      }
    }
  }

  private async runPower(
    requestId: string,
    resultType: typeof RELAY_FRAME_REVIVE_RESULT | typeof RELAY_FRAME_STOP_RESULT,
    action: (() => Promise<PowerResult>) | undefined,
    name: string,
  ): Promise<void> {
    const result: PowerResult = action
      ? await action().catch((err: unknown) => ({
          ok: false,
          lines: [`${name}に失敗しました: ${err instanceof Error ? err.message : String(err)}`],
        }))
      : { ok: false, lines: [`この中継エージェントは${name}に対応していません`] };
    this.deps.send(encodeRelayFrame(resultType, requestId, encodePowerResult(result)));
  }

  /** WebSocket が切れたとき、sshd への接続も全て閉じる */
  closeAll(): void {
    for (const socket of this.sockets.values()) socket.end();
    this.sockets.clear();
  }
}

/** 再接続の間隔 (RL-01): 1秒から最大30秒まで指数に延ばす */
export function nextBackoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
}
