import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  RESTART_REQUEST_FILE,
  TURN_STATE_FILE,
  clearCurrentTurnForTest,
  noteSessionStarted,
  noteTurnEnded,
  noteTurnStarted,
  restartRequestMark,
  runRestartTool,
  sessionEndedMark,
  shouldWriteTurnEnded,
  turnEndedMark,
  turnRunningMark,
} from "../src/restart-request.js";
import { state } from "../src/state.js";
import { emptyWakeQueue } from "../src/wake-queue.js";

function fakeCaps(options: { failWrite?: boolean } = {}) {
  const written: Record<string, string> = {};
  const caps = {
    processRun: async (argv: string[]) =>
      argv[0] === "printenv"
        ? { exitCode: 0, stdout: "/home/t\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    fsWrite: async (path: string, text: string) => {
      if (options.failWrite) throw new Error("disk full");
      written[path] = text;
    },
    fsRead: async () => {
      throw new Error("ENOENT");
    },
    clockEvery: () => undefined,
  } as unknown as Caps;
  return { caps, written };
}

const requestPath = `/home/t/${RESTART_REQUEST_FILE}`;
const turnPath = `/home/t/${TURN_STATE_FILE}`;

beforeEach(() => {
  clearCurrentTurnForTest();
  state.wakeQueue = emptyWakeQueue();
});

describe("起動し直しの予約の道具", () => {
  it("予約を JSON 1行で書き、まだ起動し直していないことを返す", async () => {
    const { caps, written } = fakeCaps();
    const out = (await runRestartTool(caps, { reason: "mod の版上げ" }, 1_700_000_000_000)) as {
      requested_at: number;
      reason: string;
      note: string;
    };
    expect(JSON.parse(written[requestPath] ?? "")).toEqual({
      requested_at: 1_700_000_000_000,
      reason: "mod の版上げ",
    });
    expect(written[requestPath]?.trim().split("\n")).toHaveLength(1);
    expect(out.requested_at).toBe(1_700_000_000_000);
    expect(out.note).toContain(
      "まだ起動し直していない。ターンの終わりに見張りが起動し直す。自分で kickstart しないこと",
    );
  });

  it("もう一度呼ぶと上書きされ、cancel: true で requested_at: 0 になる", async () => {
    const { caps, written } = fakeCaps();
    await runRestartTool(caps, { reason: "最初" }, 1000);
    await runRestartTool(caps, { reason: "次" }, 2000);
    expect(JSON.parse(written[requestPath] ?? "")).toEqual({ requested_at: 2000, reason: "次" });
    const out = (await runRestartTool(caps, { cancel: true }, 3000)) as {
      requested_at: number;
      cancelled: boolean;
    };
    expect(JSON.parse(written[requestPath] ?? "")).toEqual({ requested_at: 0, reason: "" });
    expect(out).toMatchObject({ requested_at: 0, cancelled: true });
  });

  it("理由は1行にそろえて200文字で切り詰める", () => {
    const mark = restartRequestMark({ reason: `あ\nい${"う".repeat(300)}` }, 1000);
    expect(mark.reason).not.toContain("\n");
    expect([...mark.reason]).toHaveLength(200);
    expect(mark.reason.startsWith("あ いう")).toBe(true);
  });

  it("書けなければ予約できていないことをエラーで返す", async () => {
    const { caps } = fakeCaps({ failWrite: true });
    const out = (await runRestartTool(caps, { reason: "x" }, 1000)) as {
      error: { code: string; message: string };
    };
    expect(out.error.code).toBe("restart_request_failed");
    expect(out.error.message).toContain("予約はできていない");
  });
});

describe("ターンの印", () => {
  it("印の形が決めたとおりになる", () => {
    expect(turnRunningMark("t1", 100)).toEqual({
      state: "running",
      turn_id: "t1",
      started_at: 100,
      ended_at: 0,
    });
    expect(turnEndedMark("t1", 100, 250)).toEqual({
      state: "ended",
      turn_id: "t1",
      started_at: 100,
      ended_at: 250,
    });
    expect(sessionEndedMark(300)).toEqual({ state: "ended", turn_id: null, ended_at: 300 });
  });

  it("session.start・turn.start・turn.complete で印が書かれる", async () => {
    const { caps, written } = fakeCaps();
    await noteSessionStarted(caps, "https://hub.example", 300);
    expect(JSON.parse(written[turnPath] ?? "")).toEqual({
      state: "ended",
      turn_id: null,
      ended_at: 300,
    });
    await noteTurnStarted(caps, "https://hub.example", "t1", 400);
    expect(JSON.parse(written[turnPath] ?? "")).toEqual({
      state: "running",
      turn_id: "t1",
      started_at: 400,
      ended_at: 0,
    });
    await expect(noteTurnEnded(caps, "https://hub.example", "t1", false, 900)).resolves.toBe(true);
    expect(JSON.parse(written[turnPath] ?? "")).toEqual({
      state: "ended",
      turn_id: "t1",
      started_at: 400,
      ended_at: 900,
    });
  });

  it("連鎖の間に次のターンが始まっていたら ended を書かない", async () => {
    const { caps, written } = fakeCaps();
    await noteTurnStarted(caps, "https://hub.example", "t1", 400);
    await noteTurnStarted(caps, "https://hub.example", "t2", 500);
    await expect(noteTurnEnded(caps, "https://hub.example", "t1", true, 900)).resolves.toBe(false);
    expect(JSON.parse(written[turnPath] ?? "")).toEqual({
      state: "running",
      turn_id: "t2",
      started_at: 500,
      ended_at: 0,
    });
    expect(
      shouldWriteTurnEnded({ conductorWorking: true, currentTurnId: "t2", endedTurnId: "t2" }),
    ).toBe(false);
    expect(
      shouldWriteTurnEnded({ conductorWorking: false, currentTurnId: "t2", endedTurnId: "t2" }),
    ).toBe(true);
  });

  it("印を書けなければ起こしのお知らせに入れる", async () => {
    const { caps } = fakeCaps({ failWrite: true });
    await noteTurnStarted(caps, "", "t1", 400);
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]).toMatchObject({
      kind: "restart",
      action: "mark-failed",
      category: "attention",
    });
    expect(state.wakeQueue.items[0]?.text).toContain("ターンの印を書けませんでした");
  });
});
