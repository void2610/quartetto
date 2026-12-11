import { beforeEach, describe, expect, it } from "vitest";
import {
  acceptanceDetail,
  acceptanceRefusal,
  clearViewedForTest,
  lastReportAt,
  recordViewedRead,
  runAcceptTool,
} from "../src/acceptance.js";
import type { Caps, HubFetch } from "../src/caps.js";

const TASK = "tsk_0123456789abcdef";
const SYM = "sym_0123456789abcdef";
const REPORT_AT = "2026-12-10T05:00:00.000Z";
const reportMs = Date.parse(REPORT_AT);

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function capsWith(
  accepted: boolean,
  taskExtra: Record<string, unknown> = {},
): { caps: Caps; posts: unknown[] } {
  const posts: unknown[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") {
      posts.push(JSON.parse(init.body ?? "{}"));
      return json(201, {
        accepted,
        remaining: accepted ? [] : [{ id: SYM, words: "レンズの向こうが見える", scene: null }],
      });
    }
    if (url.endsWith(`/v1/tasks/${TASK}`)) {
      return json(200, {
        ...taskExtra,
        leases: [{ acquired_at: "2026-12-10T04:00:00.000Z" }],
        recent_events: [
          { type: "worker.status", created_at: REPORT_AT, payload: { state: "finished" } },
        ],
      });
    }
    if (url.endsWith("/v1/projects/game")) {
      return json(200, { id: "game", config: { deliverable_view: "video" } });
    }
    return json(404, { error: { code: "not_found", message: url } });
  }) as unknown as HubFetch;
  return { caps: { fetch } as unknown as Caps, posts };
}

const input = (images: string[]) => ({
  task_id: TASK,
  checks: [{ symptom_id: SYM, verdict: "fixed", images, frames: "傾け f56・f72" }],
});

describe("症状の受け取りの道具", () => {
  beforeEach(() => clearViewedForTest());

  it("最後の報告より後に Read した画像だけを挙げれば、Hub の受け取りへ送る", async () => {
    recordViewedRead({ file_path: "/tmp/qt-scope/fix/grid.png" }, reportMs + 1000);
    const { caps, posts } = capsWith(true);
    const out = await runAcceptTool(
      caps,
      "https://hub.example",
      input(["/tmp/qt-scope/fix/grid.png"]),
    );
    expect(out).toMatchObject({ accepted: true });
    expect(posts).toEqual([
      { checks: input([]).checks.map((c) => ({ ...c, images: ["/tmp/qt-scope/fix/grid.png"] })) },
    ]);
  });

  it("報告より前に見た画像・見ていない画像・動画は断り、Hub へ送らない", async () => {
    recordViewedRead({ file_path: "/tmp/old.png" }, reportMs - 1000);
    recordViewedRead({ file_path: "/tmp/clip.mp4" }, reportMs + 1000);
    const { caps, posts } = capsWith(true);
    const out = (await runAcceptTool(
      caps,
      "https://hub.example",
      input(["/tmp/old.png", "/tmp/never.png", "/tmp/clip.mp4"]),
    )) as { error: { message: string } };
    expect(out.error.message).toContain("/tmp/old.png");
    expect(out.error.message).toContain("/tmp/never.png");
    expect(out.error.message).toContain("/tmp/clip.mp4");
    expect(posts).toEqual([]);
  });

  it("残る症状があれば、受け取らずに差し戻しを促す", async () => {
    recordViewedRead({ file_path: "/tmp/qt-scope/fix/grid.png" }, reportMs + 1000);
    const { caps } = capsWith(false);
    const out = (await runAcceptTool(
      caps,
      "https://hub.example",
      input(["/tmp/qt-scope/fix/grid.png"]),
    )) as { accepted: boolean; next: string };
    expect(out.accepted).toBe(false);
    expect(out.next).toContain("qt_exec_send");
  });

  it("動画で見るプロジェクトは、doc か video の成果物が無ければ受け取らずに断る", async () => {
    recordViewedRead({ file_path: "/tmp/qt-scope/fix/grid.png" }, reportMs + 1000);
    const bare = capsWith(true, {
      project_id: "game",
      artifacts: [{ kind: "url", ref: "https://app.diversion.dev/x" }],
    });
    const refused = (await runAcceptTool(
      bare.caps,
      "https://hub.example",
      input(["/tmp/qt-scope/fix/grid.png"]),
    )) as { error: { message: string } };
    expect(refused.error.message).toContain("kind: doc");
    expect(bare.posts).toEqual([]);

    const withPage = capsWith(true, {
      project_id: "game",
      artifacts: [{ kind: "doc", ref: "https://claude.ai/artifact/x#clip-1" }],
    });
    const out = await runAcceptTool(
      withPage.caps,
      "https://hub.example",
      input(["/tmp/qt-scope/fix/grid.png"]),
    );
    expect(out).toMatchObject({ accepted: true });
    expect(withPage.posts).toHaveLength(1);
  });

  it("報告が見当たらなければ、最後に作業を渡した時刻を基準にする", () => {
    expect(lastReportAt({ leases: [{ acquired_at: "2026-12-10T04:00:00.000Z" }] })).toBe(
      Date.parse("2026-12-10T04:00:00.000Z"),
    );
    expect(lastReportAt({})).toBe(0);
  });

  it("前の報告と同じコミットだけを載せた報告は起点にせず、新しいコミットや画像の報告は起点にする", () => {
    const commit = { kind: "commit", ref: "https://vcs.example/commit/199" };
    const finished = (at: string, deliverables?: unknown[]) => ({
      type: "worker.status",
      created_at: at,
      payload: { state: "finished", ...(deliverables ? { deliverables } : {}) },
    });
    const v6 = finished("2026-12-11T12:12:00.000Z", [commit, { kind: "video", ref: "a.mp4" }]);
    const table = finished("2026-12-11T12:18:00.000Z", [commit]);
    expect(lastReportAt({ recent_events: [table, v6] })).toBe(Date.parse(v6.created_at));
    const next = finished("2026-12-11T12:30:00.000Z", [
      { kind: "commit", ref: "https://vcs.example/commit/200" },
    ]);
    expect(lastReportAt({ recent_events: [next, table, v6] })).toBe(Date.parse(next.created_at));
    // 成果物の無い報告と、成果物を写していない古い出来事は、見る物があったものとして起点にする
    const empty = finished("2026-12-11T12:40:00.000Z", []);
    expect(lastReportAt({ recent_events: [empty, v6] })).toBe(Date.parse(empty.created_at));
    const old = finished("2026-12-11T12:50:00.000Z");
    expect(lastReportAt({ recent_events: [old, v6] })).toBe(Date.parse(old.created_at));
  });
});

describe("受け取りの無い閉じを断る (acceptanceRefusal)", () => {
  const LEASE = "lse_0123456789abcdef";
  const finished = {
    type: "worker.status",
    lease_id: LEASE,
    created_at: REPORT_AT,
    payload: { state: "finished" },
  };
  const fetchTask = (task: Record<string, unknown>) =>
    (async () => json(200, task)) as unknown as HubFetch;
  const symptoms = [{ id: SYM, words: "レンズの向こうが見える" }];

  it("症状の無いタスクは通す", async () => {
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms: [], recent_events: [finished] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("済みを報告した Worker を、受け取らないまま閉じようとしたら症状の原文を挙げて断る", async () => {
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, recent_events: [finished] }),
      "https://hub.example",
      TASK,
      LEASE,
    );
    expect(reason).toContain("レンズの向こうが見える");
    expect(reason).toContain("qt_task_accept");
  });

  it("最後の報告の後に受け取っていれば通す", async () => {
    const accepted = { type: "task.accepted", created_at: "2026-12-10T05:10:00.000Z", payload: {} };
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms, recent_events: [accepted, finished] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("最後の報告を差し戻した後に閉じようとしたら、続けさせる道と Worker を替える道を案内して断る", async () => {
    const failed = {
      type: "task.acceptance_failed",
      created_at: "2026-12-10T05:10:00.000Z",
      payload: {},
    };
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, recent_events: [failed, finished] }),
      "https://hub.example",
      TASK,
      LEASE,
    );
    expect(reason).toContain("差し戻し済み");
    expect(reason).toContain("qt_exec_send");
    expect(reason).toContain("qt_exec_cancel");
  });

  it("済みを報告していない Worker を閉じるのは止めない (完了にならないため)", async () => {
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms, recent_events: [] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("Conductor 自身の作業 (lease を渡さない) は、作業を始めた後の受け取りが無ければ断る", async () => {
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, leases: [{ acquired_at: REPORT_AT }], recent_events: [] }),
      "https://hub.example",
      TASK,
    );
    expect(reason).toContain(SYM);
  });
});

describe("済みの報告の起こしに症状を並べる", () => {
  it("症状の原文と場面を番号つきで並べ、qt_task_accept を促す", () => {
    const text = acceptanceDetail([
      { id: SYM, words: "レンズの向こうが見える", scene: "ADS の傾け" },
      { id: "sym_00000000000000b2", words: "黒い部品が浮く", scene: null },
    ]);
    expect(text).toContain("症状 2 件");
    expect(text).toContain(`(1) ${SYM}「レンズの向こうが見える」（場面: ADS の傾け）`);
    expect(text).toContain("(2) sym_00000000000000b2「黒い部品が浮く」");
    expect(text).toContain("qt_task_accept");
  });

  it("症状が無ければ何も足さない", () => {
    expect(acceptanceDetail([])).toBe("");
  });
});
