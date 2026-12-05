import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  ORGANIZER_ENVIRONMENT_ID,
  ORGANIZER_FILE,
  ORGANIZER_GATHER_MS,
  ORGANIZER_MAX_RUN_MS,
  organizerBrief,
  organizerState,
  organizerTick,
  resetOrganizer,
} from "../src/organizer.js";

const HUB = "https://quartetto-hub.void2610.workers.dev";
// 日本時間 12/4 10:00
const T0 = Date.parse("2026-12-04T01:00:00Z");
const MIN = 60_000;

interface World {
  caps: Caps;
  calls: { tool: string; input: Record<string, unknown> }[];
  files: Record<string, string>;
  setAnswered: (times: number[]) => void;
  setBucket: (bucket: string) => void;
  setDreaming: (createdAt: number | null) => void;
}

function world(): World {
  const calls: World["calls"] = [];
  const files: Record<string, string> = {};
  let answered: number[] = [];
  let dreaming: number | null = null;
  let bucket = "SESSION_STATUS_BUCKET_WORKING";
  let n = 0;
  const caps = {
    fetch: async (url: string) => {
      const body = url.includes("/v1/memory-reviews")
        ? { items: answered.map((t) => ({ answered_at: new Date(t).toISOString() })) }
        : url.includes("/v1/dreaming/latest")
          ? {
              latest:
                dreaming === null
                  ? null
                  : { ref: "dreaming:x", created_at: new Date(dreaming).toISOString() },
            }
          : {};
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    },
    toolCall: async (input: { tool: string } & Record<string, unknown>) => {
      const { tool, ...rest } = input;
      const name = tool.replace("mcp__claude-code-remote__", "");
      calls.push({ tool: name, input: rest });
      const ccr =
        name === "create_session"
          ? { session_id: `session_${++n}` }
          : name === "get_session"
            ? { status_bucket: bucket }
            : {};
      return { result: [{ type: "text", text: JSON.stringify({ ccr }) }] };
    },
    processRun: async (argv: string[]) =>
      argv[0] === "printenv"
        ? { exitCode: 0, stdout: "/home/t\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    fsWrite: async (path: string, text: string) => {
      files[path] = text;
    },
    fsRead: async (path: string) => {
      const v = files[path];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
  } as unknown as Caps;
  return {
    caps,
    calls,
    files,
    setAnswered: (t) => {
      answered = t;
    },
    setBucket: (b) => {
      bucket = b;
    },
    setDreaming: (t) => {
      dreaming = t;
    },
  };
}

const created = (w: World) => w.calls.filter((c) => c.tool === "create_session");

beforeEach(() => {
  resetOrganizer();
});

describe("記憶の整理役の起動", () => {
  it("毎日1回、日本時間 0:30 を過ぎたら Default の環境で整理役のセッションを1つ起こす", async () => {
    const w = world();
    // 日本時間 12/4 0:10 はまだ dreaming の前
    await organizerTick(w.caps, HUB, Date.parse("2026-12-03T15:10:00Z"));
    expect(created(w)).toHaveLength(0);
    const r = await organizerTick(w.caps, HUB, Date.parse("2026-12-03T15:40:00Z"));
    expect(r.started).toEqual({ sessionId: "session_1", trigger: "daily" });
    expect(created(w)[0]?.input).toMatchObject({
      environment_id: ORGANIZER_ENVIRONMENT_ID,
      title: "[qt] 記憶の整理役",
      tags: ["quartetto", "memory-organizer"],
    });
    expect(String(created(w)[0]?.input.prompt)).toContain("# 記憶の整理役");
    expect(created(w)[0]?.input).not.toHaveProperty("source_url");
  });

  it("同じ日のうちは、終わった後も毎日の分では起こし直さない", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0);
    w.setBucket("SESSION_STATUS_BUCKET_COMPLETED");
    await organizerTick(w.caps, HUB, T0 + 30 * MIN);
    await organizerTick(w.caps, HUB, T0 + 60 * MIN);
    expect(created(w)).toHaveLength(1);
  });

  it("指示が来てから5分まとめて起こし、その間に次の指示が来たら延ばす", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04" });
    w.setAnswered([T0]);
    expect((await organizerTick(w.caps, HUB, T0 + 2 * MIN)).started).toBeUndefined();
    w.setAnswered([T0, T0 + 4 * MIN]);
    expect((await organizerTick(w.caps, HUB, T0 + ORGANIZER_GATHER_MS)).started).toBeUndefined();
    const r = await organizerTick(w.caps, HUB, T0 + 4 * MIN + ORGANIZER_GATHER_MS);
    expect(r.started?.trigger).toBe("instruction");
    expect(created(w)).toHaveLength(1);
  });

  it("走っている間は2つ目を起こさず、終わったらアーカイブしてから、間に来た指示で起こす", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04" });
    w.setAnswered([T0]);
    await organizerTick(w.caps, HUB, T0 + ORGANIZER_GATHER_MS);
    expect(created(w)).toHaveLength(1);
    // 走っている間に新しい指示が来ても、2つ目は起こさない
    w.setAnswered([T0, T0 + 10 * MIN]);
    const during = await organizerTick(w.caps, HUB, T0 + 20 * MIN);
    expect(during.running).toBe("session_1");
    expect(created(w)).toHaveLength(1);
    // 終わったらアーカイブし、間に来た指示のために次を1つ起こす
    w.setBucket("SESSION_STATUS_BUCKET_COMPLETED");
    const after = await organizerTick(w.caps, HUB, T0 + 30 * MIN);
    expect(after.archived).toBe("session_1");
    expect(w.calls.map((c) => c.tool)).toContain("archive_session");
    expect(after.started?.sessionId).toBe("session_2");
    // 直し終えた (起こした後に新しい答えが無い) なら、それ以上は起こさない
    w.setBucket("SESSION_STATUS_BUCKET_COMPLETED");
    w.setAnswered([T0, T0 + 10 * MIN]);
    const done = await organizerTick(w.caps, HUB, T0 + 60 * MIN);
    expect(done.archived).toBe("session_2");
    expect(done.started).toBeUndefined();
    expect(created(w)).toHaveLength(2);
  });

  it("答えが前に起こした時刻より古ければ起こさない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w.setAnswered([T0 - 10 * MIN]);
    await organizerTick(w.caps, HUB, T0 + 30 * MIN);
    expect(created(w)).toHaveLength(0);
  });

  it("前に起こした後に dreaming の提案ができたら起こし、無ければ起こさず、走っている間は起こさない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w.setDreaming(T0 - MIN);
    expect((await organizerTick(w.caps, HUB, T0 + MIN)).started).toBeUndefined();
    w.setDreaming(T0 + 2 * MIN);
    const r = await organizerTick(w.caps, HUB, T0 + 3 * MIN);
    expect(r.started).toEqual({ sessionId: "session_1", trigger: "dreaming" });
    // 走っている間に次の提案ができても2つ目は起こさない
    w.setDreaming(T0 + 4 * MIN);
    expect((await organizerTick(w.caps, HUB, T0 + 5 * MIN)).running).toBe("session_1");
    expect(created(w)).toHaveLength(1);
    // 終わった後は、起こした後にできた提案のために次の1回を起こす
    w.setBucket("SESSION_STATUS_BUCKET_COMPLETED");
    const after = await organizerTick(w.caps, HUB, T0 + 10 * MIN);
    expect(after.started?.trigger).toBe("dreaming");
    // 起こした後に新しい提案が無ければ起こさない
    const done = await organizerTick(w.caps, HUB, T0 + 20 * MIN);
    expect(done.started).toBeUndefined();
    expect(created(w)).toHaveLength(2);
  });

  it("0:30 前に cron の提案で起こしたら、同じ日の毎日の分では起こし直さない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-03", lastStartAt: T0 - 24 * 60 * MIN });
    // 日本時間 12/4 0:01 に cron の提案ができた
    w.setDreaming(Date.parse("2026-12-03T15:01:00Z"));
    const r = await organizerTick(w.caps, HUB, Date.parse("2026-12-03T15:04:00Z"));
    expect(r.started?.trigger).toBe("dreaming");
    w.setBucket("SESSION_STATUS_BUCKET_COMPLETED");
    await organizerTick(w.caps, HUB, Date.parse("2026-12-03T15:40:00Z"));
    expect(created(w)).toHaveLength(1);
  });

  it("終わらないまま上限を過ぎたセッションは止めてアーカイブする", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0);
    await organizerTick(w.caps, HUB, T0 + ORGANIZER_MAX_RUN_MS + MIN);
    const tools = w.calls.map((c) => c.tool);
    expect(tools).toContain("interrupt_session");
    expect(tools).toContain("archive_session");
    expect(organizerState().running).toBeNull();
  });

  it("起動し直しても、走っているセッションと毎日の分を覚えている", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0);
    expect(w.files[`/home/t/${ORGANIZER_FILE}`]).toContain("session_1");
    resetOrganizer();
    const r = await organizerTick(w.caps, HUB, T0 + MIN);
    expect(r.running).toBe("session_1");
    expect(created(w)).toHaveLength(1);
  });
});

describe("整理役への指示書", () => {
  it("Hub の URL と、使ったことにしない読み方と、触らないものを書く", () => {
    const text = organizerBrief(`${HUB}/`, "2026-12-04");
    expect(text).toContain(`${HUB}/v1/memories?status=active&touch=false`);
    expect(text).toContain("今日は 2026-12-04");
    expect(text).toContain("POST /v1/memory-reviews/<id>/applied");
    expect(text).toContain("消すのは、人間が消す・外すと言ったときだけ");
    expect(text).toContain("記憶と見直し以外");
    expect(text).toContain("content が120字を超える記憶を");
    expect(text).toContain('"source": "organizer:shorten"');
  });
});
