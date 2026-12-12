import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  hostPathShell,
  linkReportedVideos,
  mediaMimeOf,
  reportKeyOf,
  uploadScript,
  videoMimeOf,
} from "../src/report-videos.js";

const ctx = {
  lease: {
    id: "lse_00000000000000aa",
    executor_id: "muse",
    task_id: "tsk_00000000000000bb",
    external_ref: {},
  },
  executor: { id: "muse", kind: "muse", capabilities: [], config: {} },
  project: { id: "ultrarealfps", repo: null, config: {} },
  host: { id: "host-a", access_policy: null, config: { ssh_host: "host-a" } },
} as unknown as LeaseWithContext;

function fakeCaps(stdout: string, exitCode = 0) {
  const scripts: string[] = [];
  const puts: Record<string, unknown>[] = [];
  const fetch = (async (_url: string, init?: { body?: string }) => {
    if (init?.body) puts.push(JSON.parse(init.body) as Record<string, unknown>);
    return { ok: true, status: 200, headers: {}, text: "{}" };
  }) as unknown as HubFetch;
  const processRun = async (argv: readonly string[]) => {
    scripts.push(String(argv[2]));
    return { stdout, stderr: "", exitCode };
  };
  return { caps: { fetch, processRun } as unknown as Caps, scripts, puts };
}

describe("報告の録画を Hub に上げる", () => {
  it("録画の形式とパスを実行先のシェルの形にする", () => {
    expect(videoMimeOf("/a/b.MP4")).toBe("video/mp4");
    expect(videoMimeOf("/a/b.png")).toBeNull();
    expect(mediaMimeOf("image", "/a/b.PNG")).toBe("image/png");
    expect(mediaMimeOf("image", "C:\\P\\b.jpg")).toBe("image/jpeg");
    expect(mediaMimeOf("image", "/a/b.webp")).toBe("image/webp");
    expect(mediaMimeOf("image", "/a/b.mp4")).toBeNull();
    expect(hostPathShell("C:\\Users\\x\\Saved\\a b.mp4")).toBe("'/mnt/c/Users/x/Saved/a b.mp4'");
    expect(hostPathShell("~/Projects/U/Saved/a.mp4")).toBe(`"$HOME"/'Projects/U/Saved/a.mp4'`);
    expect(hostPathShell("Saved/a.mp4")).toBeNull();
  });

  it("実行先の cat を curl へ流し、トークンは引数に出さない", () => {
    const s = uploadScript({
      sshHost: "host-a",
      pathShell: "'/mnt/c/a.mp4'",
      hubUrl: "https://hub.example",
      mime: "video/mp4",
      taskId: "tsk_00000000000000bb",
      name: "a.mp4",
    });
    expect(s).toContain(
      "ssh -o BatchMode=yes -o ConnectTimeout=20 'host-a' 'cat '\\''/mnt/c/a.mp4'\\'''",
    );
    expect(s).toContain("https://hub.example/v1/media?task_id=tsk_00000000000000bb&name=a.mp4");
    expect(s).toContain("--config /dev/fd/3");
    expect(s).toContain('"$QT_HUB_TOKEN_FILE"');
  });

  it("上げた録画を kind: video の成果物にし、同じ報告の同じ元のパスは上げ直さない", async () => {
    const { caps, scripts, puts } = fakeCaps(JSON.stringify({ id: "med_00000000000000cc" }));
    const n = await linkReportedVideos(
      caps,
      "https://hub.example",
      ctx,
      [
        { kind: "video", ref: "C:\\P\\Saved\\new.mp4" },
        { kind: "video", ref: "C:\\P\\Saved\\old.mp4" },
        { kind: "file", ref: "C:\\P\\Saved\\band.jpg" },
      ],
      [
        {
          kind: "video",
          ref: "https://hub.example/v1/media/med_x",
          data: { host_path: "C:\\P\\Saved\\old.mp4", report_key: "r1" },
        },
      ],
      "r1",
    );
    expect(n).toBe(1);
    expect(scripts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      kind: "video",
      ref: "https://hub.example/v1/media/med_00000000000000cc",
      task_id: "tsk_00000000000000bb",
      data: { title: "new.mp4", host_path: "C:\\P\\Saved\\new.mp4", report_key: "r1" },
    });
  });

  it("報告の画像を Hub の media の URL に差し替える (Windows と Mac のパス)", async () => {
    const { caps, scripts, puts } = fakeCaps(JSON.stringify({ id: "med_00000000000000ee" }));
    const reported = [
      { kind: "image", ref: "C:\\P\\Saved\\before_after.jpg" },
      { kind: "image", ref: "/Users/example/Projects/P/Saved/shot.png" },
      { kind: "image", ref: "C:\\P\\Saved\\old.webp" },
    ];
    const linked = [
      {
        kind: "image",
        ref: "https://hub.example/v1/media/med_y",
        data: { host_path: "C:\\P\\Saved\\old.webp", report_key: "r1" },
      },
    ];
    expect(await linkReportedVideos(caps, "https://hub.example", ctx, reported, linked, "r1")).toBe(
      2,
    );
    expect(scripts[0]).toContain("Content-Type: image/jpeg");
    expect(scripts[0]).toContain("'/mnt/c/P/Saved/before_after.jpg'");
    expect(scripts[1]).toContain("Content-Type: image/png");
    expect(puts).toEqual([
      expect.objectContaining({
        kind: "image",
        ref: "https://hub.example/v1/media/med_00000000000000ee",
        task_id: "tsk_00000000000000bb",
        data: {
          title: "before_after.jpg",
          host_path: "C:\\P\\Saved\\before_after.jpg",
          report_key: "r1",
        },
      }),
      expect.objectContaining({
        kind: "image",
        ref: "https://hub.example/v1/media/med_00000000000000ee",
        data: {
          title: "shot.png",
          host_path: "/Users/example/Projects/P/Saved/shot.png",
          report_key: "r1",
        },
      }),
    ]);
    // 次の報告で同じパスに撮り直したら上げ直す
    expect(await linkReportedVideos(caps, "https://hub.example", ctx, reported, linked, "r2")).toBe(
      3,
    );
  });

  it("次の報告で同じパスに撮り直した録画は上げ直す", async () => {
    const { caps, puts } = fakeCaps(JSON.stringify({ id: "med_00000000000000dd" }));
    const linked = [
      {
        kind: "video",
        ref: "https://hub.example/v1/media/med_x",
        data: {
          host_path: "C:\\P\\Saved\\after.mp4",
          report_key: reportKeyOf({ summary: "1 回目" }),
        },
      },
    ];
    const reported = [{ kind: "video", ref: "C:\\P\\Saved\\after.mp4" }];
    expect(
      await linkReportedVideos(
        caps,
        "https://hub.example",
        ctx,
        reported,
        linked,
        reportKeyOf({ summary: "1 回目" }),
      ),
    ).toBe(0);
    expect(
      await linkReportedVideos(
        caps,
        "https://hub.example",
        ctx,
        reported,
        linked,
        reportKeyOf({ summary: "2 回目" }),
      ),
    ).toBe(1);
    expect(puts[0]).toMatchObject({ data: { host_path: "C:\\P\\Saved\\after.mp4" } });
  });

  it("取れなかった録画は成果物にせず、ほかを止めない", async () => {
    const { caps, puts } = fakeCaps("", 1);
    expect(
      await linkReportedVideos(
        caps,
        "https://hub.example",
        ctx,
        [{ kind: "video", ref: "/x/a.mp4" }],
        [],
        "r1",
      ),
    ).toBe(0);
    expect(puts).toHaveLength(0);
  });
});
