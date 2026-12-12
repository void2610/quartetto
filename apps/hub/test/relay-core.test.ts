import { decodeRelayFrame } from "@quartetto/core/pure/relay";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/errors.js";
import { RELAY_DOWN_BUFFER_LIMIT, RelayCore, nextRelayAlarmAt } from "../src/relay-core.js";

interface SentFrame {
  type: number;
  streamId: string;
  payload: Uint8Array;
}

function setup(nowStart = 1_000_000) {
  const sent: SentFrame[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  let nowMs = nowStart;
  let sendOk = true;
  const core = new RelayCore({
    host: "mac-b",
    now: () => nowMs,
    sendToAgent: (frame) => {
      if (!sendOk) return false;
      const decoded = decodeRelayFrame(frame);
      if (decoded) {
        sent.push({ type: decoded.type, streamId: decoded.streamId, payload: decoded.payload });
      }
      return true;
    },
    recordEvent: (type, payload) => {
      events.push({ type, payload });
    },
  });
  return {
    core,
    sent,
    events,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setSendOk: (ok: boolean) => {
      sendOk = ok;
    },
  };
}

describe("RelayCore (6.13)", () => {
  it("エージェント未接続では open が 503 agent_offline", async () => {
    const { core } = setup();
    await expect(core.openStream()).rejects.toMatchObject({ code: "agent_offline", status: 503 });
  });

  it("open は OPEN フレームを送り、relay.open を記録する", async () => {
    const { core, sent, events } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    expect(stream).toMatch(/^[0-9a-f]{32}$/);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe(1);
    expect(sent[0]?.streamId).toBe(stream);
    expect(events).toEqual([{ type: "relay.open", payload: { host: "mac-b", stream } }]);
  });

  it("同時 stream は16まで (RL-06)", async () => {
    const { core } = setup();
    core.setAgentConnected(true);
    for (let i = 0; i < 16; i++) await core.openStream();
    await expect(core.openStream()).rejects.toMatchObject({ code: "capacity_exceeded" });
  });

  it("up は順番どおりに DATA で渡し、先行した seq は欠けが埋まってから流す", async () => {
    const { core, sent } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    sent.length = 0;
    core.up(stream, 1, new TextEncoder().encode("b"));
    expect(sent).toHaveLength(0); // seq=0 がまだなので流れない
    core.up(stream, 0, new TextEncoder().encode("a"));
    expect(sent.map((f) => new TextDecoder().decode(f.payload))).toEqual(["a", "b"]);
    expect(sent.every((f) => f.type === 2)).toBe(true);
  });

  it("渡し済み seq の再送は冪等 (duplicate)", async () => {
    const { core, sent } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    sent.length = 0;
    expect(core.up(stream, 0, new Uint8Array([1]))).toEqual({ duplicate: false });
    expect(core.up(stream, 0, new Uint8Array([1]))).toEqual({ duplicate: true });
    expect(sent).toHaveLength(1);
  });

  it("エージェントが切れている間の up は、つながり直してから流れる", async () => {
    const { core, sent } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    sent.length = 0;
    core.setAgentConnected(false);
    core.up(stream, 0, new Uint8Array([7]));
    expect(sent).toHaveLength(0);
    core.setAgentConnected(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toEqual(new Uint8Array([7]));
  });

  it("down は from の位置から読み、受信済みの蓄積は捨てる", async () => {
    const { core } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    core.agentData(stream, new TextEncoder().encode("hello "));
    core.agentData(stream, new TextEncoder().encode("world"));
    const first = core.readDown(stream, 0);
    expect(first.chunks.map((c) => new TextDecoder().decode(c)).join("")).toBe("hello world");
    expect(first.closed).toBe(false);
    const rest = core.readDown(stream, 6);
    expect(rest.chunks.map((c) => new TextDecoder().decode(c)).join("")).toBe("world");
  });

  it("close は CLOSE フレームと relay.close (転送量つき) を記録し、冪等", async () => {
    const { core, sent, events } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    core.up(stream, 0, new Uint8Array([1, 2, 3]));
    core.agentData(stream, new Uint8Array([9, 9]));
    const counts = await core.closeStream(stream);
    expect(counts).toEqual({ bytes_up: 3, bytes_down: 2 });
    expect(sent.some((f) => f.type === 3 && f.streamId === stream)).toBe(true);
    const closeEvents = events.filter((e) => e.type === "relay.close");
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0]?.payload).toMatchObject({
      host: "mac-b",
      stream,
      bytes_up: 3,
      bytes_down: 2,
    });
    // 再送してもイベントは増えない
    await core.closeStream(stream);
    expect(events.filter((e) => e.type === "relay.close")).toHaveLength(1);
    // down は残りを読んでから閉じる
    const tail = core.readDown(stream, 0);
    expect(tail.closed).toBe(true);
  });

  it("エージェントからの CLOSE は down を閉じ、relay.close を記録する", async () => {
    const { core, events } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    await core.agentClose(stream);
    expect(core.readDown(stream, 0).closed).toBe(true);
    expect(events.filter((e) => e.type === "relay.close")).toHaveLength(1);
  });

  it("無い stream は not_found", async () => {
    const { core } = setup();
    core.setAgentConnected(true);
    expect(() => core.up("0".repeat(32), 0, new Uint8Array())).toThrowError(ApiError);
    await expect(core.closeStream("0".repeat(32))).rejects.toMatchObject({ code: "not_found" });
  });

  it("down の未受信が 4MiB を超えたら stream を閉じる (RL-04)", async () => {
    const { core, events } = setup();
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    core.agentData(stream, new Uint8Array(RELAY_DOWN_BUFFER_LIMIT + 1));
    // closeStream は非同期に走るため、イベント記録まで少し待つ
    await new Promise((r) => setTimeout(r, 0));
    expect(events.some((e) => e.type === "relay.close")).toBe(true);
    expect(core.readDown(stream, 0).closed).toBe(true);
  });

  it("無通信10分で sweep が閉じる (RL-06)", async () => {
    const start = 1_000_000;
    const { core, setNow, events } = setup(start);
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    setNow(start + 9 * 60_000);
    await core.sweep(start + 9 * 60_000);
    expect(events.some((e) => e.type === "relay.close")).toBe(false);
    setNow(start + 10 * 60_000 + 1);
    const result = await core.sweep(start + 10 * 60_000 + 1);
    expect(result.closedIdle).toEqual([stream]);
    expect(events.some((e) => e.type === "relay.close")).toBe(true);
  });
});

describe("nextRelayAlarmAt (次の alarm の時刻)", () => {
  const t0 = 1_000_000;

  it("無通信10分が最も早ければ、その期限を返す", () => {
    // D1 の更新は t0+11分、無通信の期限は t0+10分
    expect(
      nextRelayAlarmAt({
        streams: [{ lastActivityAt: t0, closedAt: null }],
        agentConnected: true,
        lastStatusWriteAt: t0 + 6 * 60_000,
      }),
    ).toBe(t0 + 10 * 60_000);
  });

  it("閉じて60秒の片付けが最も早ければ、その期限を返す", () => {
    // 片付けは t0+60秒、もう1本の無通信は t0+10分、D1 の更新は t0+5分
    expect(
      nextRelayAlarmAt({
        streams: [
          { lastActivityAt: t0 - 60_000, closedAt: t0 },
          { lastActivityAt: t0, closedAt: null },
        ],
        agentConnected: true,
        lastStatusWriteAt: t0,
      }),
    ).toBe(t0 + 60_000);
  });

  it("D1 の更新5分が最も早ければ、その期限を返す", () => {
    // D1 の更新は t0+5分、無通信の期限は t0+10分
    expect(
      nextRelayAlarmAt({
        streams: [{ lastActivityAt: t0, closedAt: null }],
        agentConnected: true,
        lastStatusWriteAt: t0,
      }),
    ).toBe(t0 + 5 * 60_000);
  });

  it("セッションが無く台だけがつながっていれば、D1 の更新の時刻を返す", () => {
    expect(nextRelayAlarmAt({ streams: [], agentConnected: true, lastStatusWriteAt: t0 })).toBe(
      t0 + 5 * 60_000,
    );
  });

  it("何もつながっていずセッションも無ければ、alarm を張らない (null)", () => {
    expect(
      nextRelayAlarmAt({ streams: [], agentConnected: false, lastStatusWriteAt: t0 }),
    ).toBeNull();
  });

  it("台が切れていてもセッションが残っていれば、その期限を返す", () => {
    expect(
      nextRelayAlarmAt({
        streams: [{ lastActivityAt: t0, closedAt: null }],
        agentConnected: false,
        lastStatusWriteAt: t0,
      }),
    ).toBe(t0 + 10 * 60_000);
  });

  it("期限で閉じるのが、30秒周期の掃除より遅れない", async () => {
    const start = 1_000_000;
    const { core, setNow } = setup(start);
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    // 最後の通信が周期の途中 (start+7秒) だと、30秒周期では start+10分30秒の掃除で
    // 初めて閉じる。期限の alarm は start+10分7秒で、それより早い
    setNow(start + 7_000);
    core.agentData(stream, new Uint8Array([1]));
    const next = core.nextAlarmAt(start + 6 * 60_000); // D1 の更新は start+11分で、無通信が先
    expect(next).toBe(start + 10 * 60_000 + 7_000);
    expect(next).toBeLessThan(start + 10 * 60_000 + 30_000);
    setNow(next ?? 0);
    const result = await core.sweep(next ?? 0);
    expect(result.closedIdle).toEqual([stream]);
  });

  it("閉じたセッションの片付けが、30秒周期の掃除より遅れない", async () => {
    const start = 1_000_000;
    const { core, setNow } = setup(start);
    core.setAgentConnected(true);
    const { stream } = await core.openStream();
    // start+7秒に閉じると、30秒周期では start+90秒の掃除で初めて片付く。
    // 期限の alarm は start+67秒で、それより早い
    setNow(start + 7_000);
    await core.closeStream(stream);
    const next = core.nextAlarmAt(start); // D1 の更新は start+5分で、片付けが先
    expect(next).toBe(start + 67_000);
    expect(next).toBeLessThan(start + 90_000);
    const result = await core.sweep(next ?? 0);
    expect(result.dropped).toEqual([stream]);
    expect(core.streamCount).toBe(0);
  });
});
