import { decodeRelayFrame } from "@quartetto/core/pure/relay";
import { describe, expect, it } from "vitest";
import { type ClientSocketLike, bridgeClientSocket } from "../src/relay-client-socket.js";
import { RelayCore } from "../src/relay-core.js";

class FakeSocket implements ClientSocketLike {
  sent: string[] = [];
  closedWith: number | null = null;
  private listeners: Record<string, ((event: { data: unknown }) => void)[]> = {};

  send(data: Uint8Array): void {
    if (this.closedWith !== null) throw new Error("closed");
    this.sent.push(new TextDecoder().decode(data));
  }
  close(code = 1000): void {
    this.closedWith = code;
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners[type] ??= [];
    this.listeners[type].push(listener);
  }
  emit(type: string, data?: unknown): void {
    for (const l of this.listeners[type] ?? []) l({ data });
  }
}

function setup() {
  const frames: { type: number; streamId: string; text: string }[] = [];
  const core = new RelayCore({
    host: "mac-b",
    sendToAgent: (frame) => {
      const f = decodeRelayFrame(frame);
      if (f)
        frames.push({
          type: f.type,
          streamId: f.streamId,
          text: new TextDecoder().decode(f.payload),
        });
      return true;
    },
    recordEvent: () => undefined,
  });
  core.setAgentConnected(true);
  return { core, frames };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("中継の WebSocket の口", () => {
  it("受けたバイナリを順にエージェントへ流し、エージェントの出力を WebSocket へ送る", async () => {
    const { core, frames } = setup();
    const { stream } = await core.openStream();
    const ws = new FakeSocket();
    const done = bridgeClientSocket(core, stream, ws);
    ws.emit("message", new TextEncoder().encode("ls\n").buffer);
    ws.emit("message", "文字は捨てる");
    ws.emit("message", new TextEncoder().encode("pwd\n"));
    expect(frames.filter((f) => f.type === 2).map((f) => f.text)).toEqual(["ls\n", "pwd\n"]);

    core.agentData(stream, new TextEncoder().encode("file.txt\n"));
    await tick();
    core.agentData(stream, new TextEncoder().encode("/home\n"));
    await tick();
    expect(ws.sent).toEqual(["file.txt\n", "/home\n"]);

    await core.agentClose(stream);
    await done;
    expect(ws.closedWith).toBe(1000);
  });

  it("WebSocket が閉じたら stream を閉じ、エージェントに閉じを送る", async () => {
    const { core, frames } = setup();
    const { stream } = await core.openStream();
    const ws = new FakeSocket();
    const done = bridgeClientSocket(core, stream, ws);
    ws.emit("close");
    await done;
    expect(frames.some((f) => f.type === 3 && f.streamId === stream)).toBe(true);
    expect(core.readDown(stream, 0).closed).toBe(true);
  });
});
