import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  clearVideoSheetsForTest,
  mediaIdOf,
  pickFrames,
  recordVideoSheetRead,
  runVideoFramesTool,
  sheetFilter,
  videoGuardRefusal,
} from "../src/video-frames.js";

const HUB = "https://hub.example";
const TASK = "tsk_0123456789abcdef";
const LEASE = "lse_0123456789abcdef";
const MEDIA = "med_00112233445566aa";
const REF = `${HUB}/v1/media/${MEDIA}`;

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function fakeCaps(videos: unknown[]): { caps: Caps; puts: unknown[]; runs: string[] } {
  const puts: unknown[] = [];
  const runs: string[] = [];
  const caps = {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PUT") {
        puts.push(JSON.parse(init.body ?? "{}"));
        return json(200, {});
      }
      if (url.endsWith(`/v1/leases/${LEASE}`)) return json(200, { id: LEASE, task_id: TASK });
      if (url.includes("/v1/artifacts?")) return json(200, { items: videos, next_cursor: null });
      return json(404, { error: { code: "not_found", message: url } });
    },
    hubToken: async () => "tok",
    processRun: async (argv: string[]) => {
      const script = argv[2] ?? "";
      runs.push(script);
      if (script.includes("ffprobe")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            streams: [{ nb_read_packets: "479", r_frame_rate: "60/1", width: 1280, height: 720 }],
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "/home/u/.cache/quartetto/video-frames\n", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, puts, runs };
}

const video = (over: Record<string, unknown> = {}) => ({
  kind: "video",
  ref: REF,
  created_at: "2026-12-11T16:00:00.000Z",
  data: { title: "casing_hip_stage6e.mp4" },
  ...over,
});

beforeEach(() => clearVideoSheetsForTest());

describe("mediaIdOf", () => {
  it("Console の /api/media/… と Hub の URL と id のどれからも id を取る", () => {
    expect(mediaIdOf(`/api/media/${MEDIA}`)).toBe(MEDIA);
    expect(mediaIdOf(REF)).toBe(MEDIA);
    expect(mediaIdOf(MEDIA)).toBe(MEDIA);
    expect(mediaIdOf("casing.mp4")).toBeNull();
  });
});

describe("pickFrames", () => {
  it("16 コマまでは範囲をそのまま並べる", () => {
    expect(pickFrames(479, 60, 75)).toEqual(Array.from({ length: 16 }, (_, i) => 60 + i));
  });
  it("16 コマを超えたら両端を含めて等間隔に間引く", () => {
    const frames = pickFrames(479, 0, 478);
    expect(frames).toHaveLength(16);
    expect(frames[0]).toBe(0);
    expect(frames[15]).toBe(478);
  });
  it("範囲が動画の外にはみ出したら最後のコマで止める", () => {
    expect(pickFrames(100, 95, 200)).toEqual([95, 96, 97, 98, 99]);
  });
});

describe("sheetFilter", () => {
  it("選んだコマだけを抜き、切り出してから 4 列に並べる", () => {
    const f = sheetFilter([60, 61, 62, 63, 64], [512, 400, 448, 320]);
    expect(f).toContain("select='eq(n\\,60)+eq(n\\,61)+eq(n\\,62)+eq(n\\,63)+eq(n\\,64)'");
    expect(f).toContain("crop=448:320:512:400");
    expect(f).toContain("tile=4x2");
  });
});

describe("videoGuardRefusal", () => {
  const send = {
    tool: "mcp__quartetto-conductor__qt_exec_send",
    input: { lease_id: LEASE, text: "次へ" },
  };

  it("lease のタスクに見ていない録画があれば、題と id を挙げて断る", async () => {
    const { caps } = fakeCaps([video()]);
    const out = await videoGuardRefusal(caps, HUB, send);
    expect(out).toContain("casing_hip_stage6e.mp4");
    expect(out).toContain(MEDIA);
    expect(out).toContain("qt_video_frames");
  });

  it("見た録画と、関門を入れる前の録画は数えない", async () => {
    const { caps } = fakeCaps([
      video({ data: { title: "a.mp4", conductor_viewed_at: "2026-12-11T16:10:00.000Z" } }),
      video({ created_at: "2026-12-11T14:29:40.945Z" }),
    ]);
    expect(await videoGuardRefusal(caps, HUB, send)).toBeNull();
  });

  it("承認のボタンを押すだけの送りと、関門の外の道具は止めない", async () => {
    const { caps } = fakeCaps([video()]);
    const approve = { ...send, input: { lease_id: LEASE, approve: true } };
    expect(await videoGuardRefusal(caps, HUB, approve)).toBeNull();
    const cancel = { tool: "mcp__quartetto-conductor__qt_exec_cancel", input: { lease_id: LEASE } };
    expect(await videoGuardRefusal(caps, HUB, cancel)).toBeNull();
  });

  it("受け取りは task_id のタスクで確かめる", async () => {
    const { caps } = fakeCaps([video()]);
    const accept = {
      tool: "mcp__quartetto-conductor__qt_task_accept",
      input: { task_id: TASK, checks: [] },
    };
    expect(await videoGuardRefusal(caps, HUB, accept)).toContain(MEDIA);
  });
});

describe("runVideoFramesTool と recordVideoSheetRead", () => {
  it("作った一覧画像を Read したら、その録画の成果物に見た時刻を書く", async () => {
    const { caps, puts, runs } = fakeCaps([video()]);
    const out = (await runVideoFramesTool(caps, HUB, {
      media: `/api/media/${MEDIA}`,
      from_frame: 60,
      to_frame: 75,
    })) as { image_path: string; frames: number[]; total_frames: number };
    expect(out.total_frames).toBe(479);
    expect(out.frames).toHaveLength(16);
    expect(out.image_path).toBe(`/home/u/.cache/quartetto/video-frames/${MEDIA}_f60-75.jpg`);
    expect(runs[0]).toContain(REF);
    expect(runs[0]).not.toContain("tok");

    await recordVideoSheetRead(caps, HUB, { file_path: "/other.jpg" }, new Date());
    expect(puts).toHaveLength(0);
    const at = new Date("2026-12-11T16:20:00.000Z");
    await recordVideoSheetRead(caps, HUB, { file_path: out.image_path }, at);
    expect(puts).toEqual([
      { kind: "video", ref: REF, data: { conductor_viewed_at: "2026-12-11T16:20:00.000Z" } },
    ]);
  });

  it("画像の media はコマを抜かずに落として返し、Read したら見た時刻を書く", async () => {
    const image = {
      kind: "image",
      ref: REF,
      created_at: "2026-12-11T16:00:00.000Z",
      data: { title: "before_after.jpg" },
    };
    const { caps, puts, runs } = fakeCaps([image]);
    const out = (await runVideoFramesTool(caps, HUB, { media: REF })) as {
      image_path: string;
      kind: string;
    };
    expect(out.kind).toBe("image");
    expect(out.image_path).toBe(`/home/u/.cache/quartetto/video-frames/${MEDIA}.jpg`);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain(REF);
    expect(runs[0]).not.toContain("ffprobe");
    expect(runs[0]).not.toContain("ffmpeg");
    expect(runs[0]).not.toContain("tok");

    const at = new Date("2026-12-11T16:20:00.000Z");
    await recordVideoSheetRead(caps, HUB, { file_path: out.image_path }, at);
    expect(puts).toEqual([
      { kind: "image", ref: REF, data: { conductor_viewed_at: "2026-12-11T16:20:00.000Z" } },
    ]);
  });

  it("タスクに付いていない録画は、成果物を新しく作らない", async () => {
    const { caps, puts } = fakeCaps([]);
    const out = (await runVideoFramesTool(caps, HUB, { media: MEDIA })) as { image_path: string };
    await recordVideoSheetRead(caps, HUB, { file_path: out.image_path }, new Date());
    expect(puts).toHaveLength(0);
  });
});
