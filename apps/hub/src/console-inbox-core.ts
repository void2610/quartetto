// 待ちは DO の中で抱えず Worker が DO への WebSocket で張る (DO の中で待つと、その間ずっと課金の時間に数えられる)

export const NOTIFY_MESSAGE = "notify";

/** 知らせを送る側から見た WebSocket */
export interface NotifySocket {
  send(message: string): void;
}

/** 待つ側から見た WebSocket */
export interface WaitSocket {
  addEventListener(type: "message" | "close" | "error", listener: () => void): void;
  close(code?: number, reason?: string): void;
}

/** 伝言が届いたことを、待っているすべての WebSocket へ知らせる。知らせた数を返す */
export function notifySockets(sockets: readonly NotifySocket[]): number {
  let sent = 0;
  for (const ws of sockets) {
    try {
      ws.send(NOTIFY_MESSAGE);
      sent += 1;
    } catch {
      // 閉じかけの接続は数えない
    }
  }
  return sent;
}

/** 知らせが来るまで最大 timeoutMs 待つ。届けば true、時間切れか切れたら false。最後に接続を閉じる */
export function waitOnSocket(ws: WaitSocket, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (notified: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, "done");
      } catch {
        // 既に閉じている
      }
      resolve(notified);
    };
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    ws.addEventListener("message", () => finish(true));
    ws.addEventListener("close", () => finish(false));
    ws.addEventListener("error", () => finish(false));
  });
}
