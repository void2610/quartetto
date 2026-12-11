// HTTP の口では ssh の 1 接続が 18 回前後の Worker の呼び出しになり 1 日の無料枠を使い切るので、WebSocket 1 本で受ける
import type { RelayCore } from "./relay-core.js";

/** DO の WebSocket のうち、ここで使う部分 (テストでは代役を渡す) */
export interface ClientSocketLike {
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function closeQuietly(ws: ClientSocketLike, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // もう閉じている
  }
}

/** 開いた stream と WebSocket をつなぎ、どちらかが閉じたらもう一方も閉じる */
export function bridgeClientSocket(
  core: RelayCore,
  stream: string,
  ws: ClientSocketLike,
): Promise<void> {
  let seq = 0;
  let ended = false;
  const end = async (): Promise<void> => {
    if (ended) return;
    ended = true;
    core.wakeDownWaiters(stream);
    if (core.hasStream(stream)) await core.closeStream(stream).catch(() => undefined);
  };
  ws.addEventListener("message", (event) => {
    const bytes = bytesOf(event.data);
    if (!bytes || bytes.length === 0) return;
    try {
      core.up(stream, seq++, bytes);
    } catch {
      void end();
      closeQuietly(ws, 1011, "stream gone");
    }
  });
  ws.addEventListener("close", () => void end());
  ws.addEventListener("error", () => void end());

  return (async () => {
    let offset = 0;
    for (;;) {
      let read: ReturnType<RelayCore["readDown"]>;
      try {
        read = core.readDown(stream, offset);
      } catch {
        break;
      }
      try {
        for (const chunk of read.chunks) {
          ws.send(chunk);
          offset += chunk.length;
        }
      } catch {
        break;
      }
      if (read.chunks.length > 0) continue;
      if (read.closed || ended) break;
      await core.waitForDown(stream);
    }
    closeQuietly(ws, 1000, "closed");
    await end();
  })();
}
