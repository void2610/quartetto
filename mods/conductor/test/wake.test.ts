import { beforeEach, describe, expect, it } from "vitest";
import { MUSE_ERROR_MESSAGE } from "../src/adapters/muse.js";
import { QT_MUSE_LOCK_WAIT_MS, QT_MUSE_RUN_MS, QT_MUSE_TIMEOUT_MS } from "../src/adapters/muse.js";
import { NO_REPORT_MESSAGE } from "../src/adapters/verify.js";
import type { Caps } from "../src/caps.js";
import { REPO_CI_CACHE_MS, repoHasCi } from "../src/infra-watch.js";
import {
  LEASE_STILL_MS,
  STILL_REWAKE_MS,
  noteHandled,
  noteSent,
  observeMotion,
  runningCommand,
  stillAction,
  watchSignalPayload,
} from "../src/lease-motion.js";
import { state } from "../src/state.js";
import {
  ATTENTION_GATHER_MS,
  emptyWakeQueue,
  enqueue,
  flushWake,
  resetBriefCache,
  resetFlushTimer,
} from "../src/wake-queue.js";
import {
  CONDUCTOR_PUBLISH_MESSAGE,
  MEMORY_INDEX_LINE_CHARS,
  MEMORY_INDEX_MAX_CHARS,
  MUSE_ERROR_RETRY_TEXT,
  MUSE_ERROR_WAKE_COUNT,
  NO_DELIVERABLE_MESSAGE,
  REPORT_RETRY_LIMIT,
  initEventCursor,
  memoryIndexLines,
  orphanPrs,
  prsMissingCi,
  wakeTick as rawWakeTick,
  reportPublishedArtifacts,
  restartedSince,
  skipWhileRunning,
  unstartedLabel,
  unstartedTasks,
  wakeOnSessionStart,
  workerStateDetail,
} from "../src/wake.js";
import { AGENT_CONFIG } from "./fixtures.js";

/** 見回りの後、要対応の集め時間 (30 秒) が明けた時点の送り出しまでを1回として回す */
async function wakeTick(
  caps: Caps,
  hubUrl: string,
  deps: Parameters<typeof rawWakeTick>[2] = {},
  now: Date = new Date(),
): ReturnType<typeof rawWakeTick> {
  const r = await rawWakeTick(caps, hubUrl, deps, now);
  const flushed = await flushWake(caps, hubUrl, { now: now.getTime() + ATTENTION_GATHER_MS });
  return { ...r, woke: r.woke || flushed.sent };
}

interface Route {
  match: (url: string, method: string) => boolean;
  respond: (url: string, init?: { body?: string }) => unknown;
}

function resetState(): void {
  state.eventCursor = "0";
  state.wakeQueue = emptyWakeQueue();
  state.wakeQueue.fullBriefNext = false;
  state.conductorWorking = false;
  state.lastToolCallAt = null;
  state.turnStartedAt = null;
  state.turnCompletedAt = null;
  state.conductorUsageLimitUntil = null;
  resetFlushTimer();
  resetBriefCache();
  state.contextCache = null;
  state.execStatusCache = {};
  state.leaseEpoch = {};
  state.execStatusPending = {};
  state.publishedArtifactRefs = {};
  state.restingPolledAt = {};
  state.leaseMotion = {};
  state.leaseNudgedAt = {};
  state.pendingUtterances = [];
  state.summaryCache = null;
  state.prRework = {};
  state.reportRetries = {};
  state.deliverableRetries = {};
  state.museErrorRetries = {};
  state.statusFailures = {};
  state.questionNotified = 0;
  state.ciCheckedAt = null;
  state.ciQueueCheckedAt = null;
  state.workflowRunCheckedAt = null;
  state.stuckCiPrs = [];
  state.repoCi = {};
  state.runnersCheckedAt = null;
  state.hostSweptAt = null;
  state.humanNotified = new Set();
  state.hostAlive = {};
  state.hostAliveAt = null;
}

function fakeCaps(routes: Route[]): {
  caps: Caps;
  submitted: string[];
  appended: string[];
  notified: string[];
  posted: { url: string; body: Record<string, unknown> }[];
  patched: { url: string; body: Record<string, unknown> }[];
  putted: { url: string; body: Record<string, unknown> }[];
} {
  const submitted: string[] = [];
  const appended: string[] = [];
  const notified: string[] = [];
  const posted: { url: string; body: Record<string, unknown> }[] = [];
  const patched: { url: string; body: Record<string, unknown> }[] = [];
  const putted: { url: string; body: Record<string, unknown> }[] = [];
  const caps = {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        posted.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      }
      if (method === "PATCH") {
        patched.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      }
      if (method === "PUT") {
        putted.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      }
      const route = routes.find((r) => r.match(url, method));
      const body = route ? route.respond(url, init) : {};
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    },
    promptSubmit: async (text: string) => {
      submitted.push(text);
    },
    uiLog: (text: string) => {
      appended.push(text);
    },
    uiToast: (text: string) => {
      notified.push(text);
    },
    uiStatus: () => undefined,
    processRun: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    toolCall: async () => ({}),
    modelComplete: async () => "{}",
    clockEvery: () => ({ cancel: () => undefined }),
  } as unknown as Caps;
  return { caps, submitted, appended, notified, posted, patched, putted };
}

const emptyRoutes: Route[] = [
  { match: (u, m) => u.includes("/v1/events") && m === "GET", respond: () => ({ items: [] }) },
  {
    match: (u) => u.includes("/v1/summary"),
    respond: () => ({
      tasks_by_status: {},
      active_leases: [],
      prs_needing_attention: [],
      agenda: { open_questions: 0, due: [] },
      pools: [],
    }),
  },
];

beforeEach(resetState);

describe("見回りを重ねない", () => {
  it("前の回が終わるまでは次の回を始めず、終われば次の回を始める", async () => {
    let calls = 0;
    let finish: () => void = () => undefined;
    const tick = skipWhileRunning(() => {
      calls += 1;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    tick();
    tick();
    expect(calls).toBe(1);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    tick();
    expect(calls).toBe(2);
  });

  it("前の回が失敗しても次の回を始める", async () => {
    let calls = 0;
    const tick = skipWhileRunning(async () => {
      calls += 1;
      throw new Error("qt-muse の時間切れ");
    });
    tick();
    await new Promise((r) => setTimeout(r, 0));
    tick();
    expect(calls).toBe(2);
  });
});

describe("起床ループ (7.7)", () => {
  it("cursor は最新の seq に初期化される (WK-02)", async () => {
    const { caps } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [{ seq: 41, type: "x", task_id: null, lease_id: null, payload: {} }],
        }),
      },
    ]);
    await initEventCursor(caps, "https://hub.example");
    expect(state.eventCursor).toBe("41");
  });

  it("Worker が needs_input になったら [qt-wake] で起こし、2回目は起こさない (WK-04, WK-05)", async () => {
    const event = {
      seq: 5,
      type: "worker.status",
      task_id: null,
      lease_id: "lse_0123456789abcdef",
      payload: { state: "needs_input" },
    };
    let served = false;
    const { caps, submitted, appended } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => {
          if (served) return { items: [] };
          served = true;
          return { items: [event] };
        },
      },
      ...emptyRoutes.slice(1),
    ]);
    const now = new Date("2026-11-27T00:00:00.000Z");
    const first = await wakeTick(caps, "https://hub.example", {}, now);
    expect(first.woke).toBe(true);
    expect(submitted[0]).toContain("[qt-wake]");
    expect(appended.length).toBe(1);
    expect(state.eventCursor).toBe("5");
    const second = await wakeTick(caps, "https://hub.example", {}, now);
    expect(second.woke).toBe(false);
    expect(submitted.length).toBe(1);
  });

  it("新しい question_to_human は通知する (WK-06)", async () => {
    const { caps, notified } = fakeCaps([
      emptyRoutes[0] as Route,
      {
        match: (u) => u.includes("/v1/summary"),
        respond: () => ({
          tasks_by_status: {},
          active_leases: [],
          prs_needing_attention: [],
          agenda: { open_questions: 1, due: [] },
          pools: [],
        }),
      },
    ]);
    const result = await wakeTick(caps, "https://hub.example");
    expect(result.notified).toBe(true);
    expect(notified.length).toBe(1);
  });

  it("報告が無い Worker へは最大2回までやり直しを求め、上限で起こす (FIX-11)", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const { caps, submitted } = fakeCaps(routes);
    const sent: string[] = [];
    const deps = {
      getExecStatus: async () => ({ state: "needs_input", questions: [NO_REPORT_MESSAGE] }),
      sendExec: async (_lease: unknown, text: string) => {
        sent.push(text);
      },
    };
    const base = Date.parse("2026-11-27T00:00:00.000Z");
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    expect(sent.length).toBe(1);
    expect(submitted.length).toBe(0);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * 60_000));
    expect(sent.length).toBe(REPORT_RETRY_LIMIT);
    expect(submitted.length).toBe(0);
    const third = await wakeTick(caps, "https://hub.example", deps, new Date(base + 8 * 60_000));
    expect(sent.length).toBe(REPORT_RETRY_LIMIT);
    expect(third.woke).toBe(true);
    expect(submitted[0]).toContain("報告のないまま");
  });

  it("成果物の URL の無い済み報告は成果物待ちとして分け、報告は done のまま記録する", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const { caps, posted, submitted } = fakeCaps(routes);
    const sent: string[] = [];
    const watchBeforeSend: unknown[] = [];
    const deps = {
      getExecStatus: async () => ({
        state: "finished",
        report: { status: "done", summary: "済んだ", pr: null, artifacts: [] },
      }),
      sendExec: async (_lease: unknown, text: string) => {
        watchBeforeSend.push(posted.find((p) => p.body.type === "lease.watch")?.body.payload);
        sent.push(text);
      },
    };
    const base = Date.parse("2026-12-07T00:00:00.000Z");
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    expect(sent).toEqual([NO_DELIVERABLE_MESSAGE]);
    // 送った続きでエージェントの控えが上書きされても、報告の中身は Hub に残っている
    expect(watchBeforeSend[0]).toEqual(
      expect.objectContaining({ action: "ask_deliverable", report_summary: "済んだ" }),
    );
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * 60_000));
    expect(sent).toEqual([NO_DELIVERABLE_MESSAGE, NO_DELIVERABLE_MESSAGE]);
    const workerEvents = posted
      .filter((p) => p.url.includes("/v1/events"))
      .map((p) => p.body)
      .filter((b) => b.type === "worker.status");
    expect(workerEvents).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          state: "needs_input",
          report_status: "done",
          deliverable_missing: true,
        }),
      }),
    ]);
    expect(submitted.join("\n")).toContain("成果物待ち");
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 20 * 60_000));
    expect(sent.length).toBe(REPORT_RETRY_LIMIT);
  });

  it("調べ物の済み報告に URL が無ければ Worker へ送り返さず、済みのまま Artifact を作るよう Conductor を起こす", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "muse",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
      external_ref: { work_kind: "research" },
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const { caps, posted, submitted } = fakeCaps(routes);
    const sent: string[] = [];
    const deps = {
      getExecStatus: async () => ({
        state: "finished",
        report: { status: "done", summary: "調べた", pr: null, artifacts: [] },
      }),
      sendExec: async (_lease: unknown, text: string) => {
        sent.push(text);
      },
    };
    const base = Date.parse("2026-12-07T00:00:00.000Z");
    const first = await wakeTick(caps, "https://hub.example", deps, new Date(base));
    expect(sent).toEqual([]);
    expect(first.woke).toBe(true);
    expect(submitted[0]).toContain(CONDUCTOR_PUBLISH_MESSAGE);
    // 済んだ報告のまま記録するので、Artifact を付けた時点で Hub が完了にできる
    const workerEvents = posted
      .filter((p) => p.url.includes("/v1/events"))
      .map((p) => p.body)
      .filter((b) => b.type === "worker.status");
    expect(workerEvents).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ state: "finished", report_status: "done" }),
      }),
    ]);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * 60_000));
    expect(sent).toEqual([]);
    expect(submitted.filter((t) => t.includes(CONDUCTOR_PUBLISH_MESSAGE)).length).toBe(1);
  });

  it("成果物の URL のある済み報告は finished のまま、成果物を1回だけ Hub へ登録する", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const { caps, posted, putted } = fakeCaps(routes);
    const deps = {
      getExecStatus: async () => ({
        state: "finished",
        report: {
          status: "done",
          summary: "済んだ",
          pr: "o/r#12",
          artifacts: [
            { kind: "doc", ref: "https://example.com/report" },
            { kind: "commit", ref: "https://github.com/o/r/commit/abc123" },
            { kind: "file", ref: "local/path.txt" },
          ],
        },
      }),
      sendExec: async () => undefined,
    };
    const base = Date.parse("2026-12-07T00:00:00.000Z");
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * 60_000));
    const artifactPuts = putted.filter((p) => p.url.includes("/v1/artifacts"));
    expect(artifactPuts.map((p) => p.body)).toEqual([
      { kind: "pr", ref: "o/r#12", task_id: lease.task_id, lease_id: lease.id },
      {
        kind: "doc",
        ref: "https://example.com/report",
        task_id: lease.task_id,
        lease_id: lease.id,
      },
      {
        kind: "commit",
        ref: "https://github.com/o/r/commit/abc123",
        task_id: lease.task_id,
        lease_id: lease.id,
      },
    ]);
    const workerEvents = posted
      .filter((p) => p.url.includes("/v1/events"))
      .map((p) => p.body)
      .filter((b) => b.type === "worker.status");
    expect(workerEvents).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ state: "finished", report_status: "done" }),
      }),
    ]);
  });

  it("見回りは公開した Artifact の新しい URL だけを1回、タスクの成果物へ載せる", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "mac-a",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const { caps, putted } = fakeCaps(routes);
    const artifactPuts = () => putted.filter((p) => p.url.includes("/v1/artifacts"));
    const first = "https://claude.ai/artifact/abc123";
    const second = "https://claude.ai/artifact/def456";
    let artifacts = [{ ref: first }, { ref: second }];
    const deps = {
      getExecStatus: async () => ({ state: "working", published_artifacts: artifacts }),
    };
    const base = Date.parse("2026-12-07T00:00:00.000Z");
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    expect(artifactPuts()).toEqual([
      {
        url: "https://hub.example/v1/artifacts",
        body: { kind: "doc", ref: first, task_id: lease.task_id, lease_id: lease.id },
      },
      {
        url: "https://hub.example/v1/artifacts",
        body: { kind: "doc", ref: second, task_id: lease.task_id, lease_id: lease.id },
      },
    ]);
    // 同じ URL は2回目からは送らない
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * 60_000));
    expect(artifactPuts()).toHaveLength(2);
    // 新しい URL が増えたら、その分だけ送る
    artifacts = [{ ref: first }, { ref: "https://claude.ai/artifact/ghi789" }];
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 20 * 60_000));
    expect(artifactPuts()).toHaveLength(3);
    expect(artifactPuts()[2]?.body).toEqual({
      kind: "doc",
      ref: "https://claude.ai/artifact/ghi789",
      task_id: lease.task_id,
      lease_id: lease.id,
    });
  });

  it("reportPublishedArtifacts は Hub に届かなくても止まらず、届いたときに送り直す", async () => {
    let down = true;
    const puts: unknown[] = [];
    const caps = {
      fetch: async (_url: string, init: { body?: string }) => {
        if (down) throw new Error("hub down");
        puts.push(JSON.parse(init.body ?? "{}"));
        return { ok: true, status: 200, text: "{}" };
      },
    } as unknown as Caps;
    const lease = { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef" };
    const artifacts = [{ ref: "https://claude.ai/artifact/abc123" }];
    await reportPublishedArtifacts(caps, "https://hub.example", lease, artifacts);
    expect(puts).toEqual([]);
    expect(state.publishedArtifactRefs[lease.id]).toBeUndefined();
    down = false;
    await reportPublishedArtifacts(caps, "https://hub.example", lease, artifacts);
    expect(puts).toEqual([
      { kind: "doc", ref: artifacts[0]?.ref, task_id: lease.task_id, lease_id: lease.id },
    ]);
  });

  it("prsMissingCi は Hub が追う PR のうち、CI の結果が無いまま1時間を過ぎたものだけを返す", () => {
    const now = Date.parse("2026-12-04T02:00:00Z");
    const old = "2026-12-04T00:30:00Z";
    const prs = [
      { ref: "o/g#1", project_id: "g", updated_at: old, data: { ci: null } },
      { ref: "o/g#2", project_id: "g", updated_at: old, data: { ci: "passed" } },
      {
        ref: "o/g#3",
        project_id: "g",
        updated_at: "2026-12-04T01:30:00Z",
        data: { ci: "pending" },
      },
      { ref: "o/u#4", project_id: null, updated_at: old, data: {} },
      { ref: "o/g#5", project_id: "g", updated_at: old, data: { ci: "pending" } },
    ];
    expect(prsMissingCi(prs, now).map((p) => p.ref)).toEqual(["o/g#1", "o/g#5"]);
  });

  it("repoHasCi は workflow の無いリポジトリを false とし、1日は GitHub に問い直さない", async () => {
    const asked: string[] = [];
    const counts: Record<string, number> = { "o/none": 0, "o/ci": 2 };
    const caps = {
      processRun: async (argv: string[]) => {
        const path = argv[2] ?? "";
        asked.push(path);
        const repo = path.replace(/^repos\//, "").replace(/\/actions.*$/, "");
        return { exitCode: 0, stdout: JSON.stringify({ total_count: counts[repo] }), stderr: "" };
      },
    } as unknown as Caps;
    const cache: Record<string, { has: boolean; at: number }> = {};
    const now = Date.parse("2026-12-05T00:00:00Z");
    expect(await repoHasCi(caps, "o/none", now, cache)).toBe(false);
    expect(await repoHasCi(caps, "o/ci", now, cache)).toBe(true);
    expect(await repoHasCi(caps, "o/none", now + 60_000, cache)).toBe(false);
    expect(asked).toEqual([
      "repos/o/none/actions/workflows?per_page=1",
      "repos/o/ci/actions/workflows?per_page=1",
    ]);
    await repoHasCi(caps, "o/none", now + REPO_CI_CACHE_MS, cache);
    expect(asked).toHaveLength(3);
  });

  it("repoHasCi は GitHub に問えなかったとき true にし、覚えない", async () => {
    const caps = {
      processRun: async () => ({ exitCode: 1, stdout: "", stderr: "HTTP 403" }),
    } as unknown as Caps;
    const cache: Record<string, { has: boolean; at: number }> = {};
    expect(await repoHasCi(caps, "o/x", 0, cache)).toBe(true);
    expect(cache).toEqual({});
  });

  it("orphanPrs はタスクの無い PR のうち7日動いていないものだけを古い順に返す", () => {
    const now = Date.parse("2026-12-04T00:00:00Z");
    const prs = [
      { ref: "o/g#1", updated_at: "2026-10-12T00:00:00Z", task_id: null },
      { ref: "o/g#2", updated_at: "2026-10-01T00:00:00Z", task_id: "tsk_a" },
      { ref: "o/g#3", updated_at: "2026-12-02T00:00:00Z", task_id: null },
      { ref: "o/g#4", updated_at: "2026-09-01T00:00:00Z" },
    ];
    expect(orphanPrs(prs, now).map((p) => p.ref)).toEqual(["o/g#4", "o/g#1"]);
  });

  it("unstartedTasks は人間を待たず人間が止めてもいない未着手のタスクを、2時間（人間の答えから作ったものは30分、条件待ちは6時間）を過ぎたら古い順に返す", () => {
    const now = Date.parse("2026-12-04T04:00:00Z");
    const tasks = [
      { id: "t1", status: "open", updated_at: "2026-12-04T01:00:00Z", data: {} },
      { id: "t2", status: "open", updated_at: "2026-12-04T03:00:00Z", data: {} },
      { id: "t3", status: "open", updated_at: "2026-12-04T03:00:00Z", data: { answer: "agd_x" } },
      {
        id: "t4",
        status: "open",
        updated_at: "2026-12-04T00:00:00Z",
        data: { waiting_on: "human" },
      },
      { id: "t5", status: "in_progress", updated_at: "2026-12-04T00:00:00Z", data: {} },
      { id: "t6", status: "open", updated_at: "2026-12-03T20:00:00Z", data: null },
      {
        id: "t7",
        status: "open",
        updated_at: "2026-12-03T21:00:00Z",
        data: { waiting_on: "condition", condition: "使用量が下がったら" },
      },
      {
        id: "t8",
        status: "open",
        updated_at: "2026-12-04T00:00:00Z",
        data: { waiting_on: "condition", condition: "使用量が下がったら" },
      },
      {
        id: "t9",
        status: "open",
        updated_at: "2026-12-04T01:30:00Z",
        data: { waiting_on: "conductor" },
      },
      {
        id: "t10",
        status: "open",
        updated_at: "2026-11-29T00:00:00Z",
        data: { waiting_on: "hold", condition: "人間が着手を言うまで" },
      },
      // 整理役のタスクは Conductor の起こしに出さない
      {
        id: "t11",
        status: "open",
        updated_at: "2026-11-28T00:00:00Z",
        data: { organizer: true },
      },
    ];
    expect(unstartedTasks(tasks, now).map((t) => t.id)).toEqual(["t6", "t7", "t1", "t9", "t3"]);
  });

  it("unstartedTasks は先のタスクを待つ条件待ちを、先のタスクが済むまで返さず、済めば6時間を待たずに返す", () => {
    const now = Date.parse("2026-12-04T04:00:00Z");
    const waitFor = (id: string, after: string) => ({
      id,
      status: "open",
      updated_at: "2026-12-04T03:50:00Z",
      data: { waiting_on: "condition", condition: "左手の件の後", after_task: after },
    });
    const tasks = [waitFor("t1", "tsk_running"), waitFor("t2", "tsk_finished")];
    expect(unstartedTasks(tasks, now, new Set(["tsk_running"])).map((t) => t.id)).toEqual(["t2"]);
    expect(unstartedLabel(tasks[1] as Parameters<typeof unstartedLabel>[0])).toBe(
      "t2（t2）［条件待ち（先の tsk_finished が済んだ）：左手の件の後］",
    );
  });

  it("unstartedLabel は条件待ちのタスクに見直す条件を添える", () => {
    expect(
      unstartedLabel({
        id: "t7",
        title: "verify を外へ",
        updated_at: "2026-12-03T21:00:00Z",
        data: { waiting_on: "condition", condition: "使用量が下がったら" },
      }),
    ).toBe("verify を外へ（t7）［条件待ち：使用量が下がったら］");
    expect(unstartedLabel({ id: "t1", title: "a", updated_at: "x", data: null })).toBe("a（t1）");
  });

  describe("止まった作業を Conductor が拾う", () => {
    const base = Date.parse("2026-12-03T00:00:00.000Z");
    const min = 60_000;

    it("動かない Worker と中断のタスクを要対応で起こし、同じものでは2度起こさない", async () => {
      const lease = {
        id: "lse_00000000000000aa",
        agent_id: "mac-a",
        project_id: "demo",
        task_id: "tsk_00000000000000aa",
        acquired_at: new Date(base).toISOString(),
      };
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
        {
          match: (u, m) => u.includes("/v1/agents") && m === "GET",
          respond: () => ({ items: [{ id: "mac-a", kind: "claude-local" }] }),
        },
        {
          match: (u, m) => u.includes("/v1/tasks") && u.includes("interrupted") && m === "GET",
          respond: () => ({
            items: [
              {
                id: "tsk_00000000000000bb",
                title: "途中で止めたタスク",
                updated_at: new Date(base).toISOString(),
              },
              {
                id: "tsk_00000000000000cc",
                title: "人間が止めたタスク",
                updated_at: new Date(base).toISOString(),
                data: { waiting_on: "hold" },
              },
            ],
          }),
        },
      ]);
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          last_activity_at: new Date(base).toISOString(),
        }),
      };
      const first = await wakeTick(caps, "https://hub.example", deps, new Date(base + 40 * min));
      expect(first.woke).toBe(true);
      expect(submitted[0]).toContain(`${lease.id}（mac-a）が 40 分動いていません`);
      expect(submitted[0]).toContain("タスクが中断のまま：途中で止めたタスク");
      expect(submitted[0]).not.toContain("人間が止めたタスク");
      const again = await wakeTick(caps, "https://hub.example", deps, new Date(base + 50 * min));
      expect(again.woke).toBe(false);
    });
  });

  describe("取り消したタスクに付いたままの Worker", () => {
    const lease = {
      id: "lse_00000000000000cc",
      agent_id: "muse",
      project_id: "demo",
      task_id: "tsk_00000000000000cc",
      acquired_at: "2026-12-04T00:00:00.000Z",
    };
    const routes = (attached: (typeof lease)[]): Route[] => [
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [
            {
              seq: 950,
              type: "task.cancelled",
              task_id: lease.task_id,
              lease_id: null,
              payload: {},
            },
          ],
        }),
      },
      ...emptyRoutes.slice(1),
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: attached }),
      },
    ];

    it("タスクが取り消されたら、付いている lease を閉じるよう要対応で起こす", async () => {
      const { caps, submitted } = fakeCaps(routes([lease]));
      const result = await wakeTick(caps, "https://hub.example", {}, new Date());
      expect(result.woke).toBe(true);
      expect(submitted[0]).toContain(
        `取り消したタスク ${lease.task_id} に Worker ${lease.id}（muse）が付いたまま`,
      );
    });

    it("付いている lease が無ければ起こさない", async () => {
      const { caps } = fakeCaps(routes([]));
      const result = await wakeTick(caps, "https://hub.example", {}, new Date());
      expect(result.woke).toBe(false);
      expect(state.wakeQueue.items.some((e) => e.key.includes("task_cancelled"))).toBe(false);
    });
  });

  describe("状態が取れない Worker (WK-08)", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "muse",
      project_id: "demo",
      task_id: null,
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
    ];
    const base = Date.parse("2026-11-29T00:00:00.000Z");
    const min = 60_000;
    const failing = (message = "ssh: ProxyCommand failed") => ({
      getExecStatus: async () => {
        throw new Error(message);
      },
    });
    const tick = (caps: Caps, deps: object, atMin: number) =>
      wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));

    it("2回続けて失敗したら起こし、1回では起こさない", async () => {
      const { caps, submitted } = fakeCaps(routes);
      expect((await tick(caps, failing(), 0)).woke).toBe(false);
      expect(state.statusFailures[lease.id]?.count).toBe(1);
      expect((await tick(caps, failing(), 2)).woke).toBe(true);
      expect(submitted[0]).toContain("[qt-wake]");
      expect(submitted[0]).toContain(
        `${lease.id}（muse）の状態を取れません：ssh: ProxyCommand failed`,
      );
    });

    it("成功したら数を戻す", async () => {
      const { caps, submitted } = fakeCaps(routes);
      await tick(caps, failing(), 0);
      await tick(caps, { getExecStatus: async () => ({ state: "working" }) }, 2);
      expect(state.statusFailures[lease.id]).toBeUndefined();
      await tick(caps, failing(), 4);
      expect(submitted.filter((t) => t.includes("取れません")).length).toBe(0);
    });

    it("同じ失敗の文では 30 分あけ、別の文なら 5 分の間隔で起こす", async () => {
      const { caps, submitted } = fakeCaps(routes);
      await tick(caps, failing(), 0);
      await tick(caps, failing(), 2);
      expect(submitted.length).toBe(1);
      await tick(caps, failing(), 10);
      await tick(caps, failing(), 31);
      expect(submitted.length).toBe(1);
      await tick(caps, failing(), 33);
      expect(submitted.length).toBe(2);
      await tick(caps, failing("別の失敗"), 34);
      expect(submitted.length).toBe(2);
      await tick(caps, failing("別の失敗"), 39);
      expect(submitted.length).toBe(3);
    });

    it("最短 5 分の間隔を守り、先送りしたぶんは次の回に起こす", async () => {
      const { caps, submitted } = fakeCaps(routes);
      state.wakeQueue.lastWakeAt = base;
      await tick(caps, failing(), 1);
      await tick(caps, failing(), 2);
      expect(submitted.length).toBe(0);
      await tick(caps, failing(), 6);
      expect(submitted.length).toBe(1);
    });
  });

  it("積んでいた発言を再送する (UT-02)", async () => {
    const { caps } = fakeCaps(emptyRoutes);
    state.pendingUtterances = [{ session_id: "s1", text: "原文" }];
    const result = await wakeTick(caps, "https://hub.example");
    expect(result.resent).toBe(1);
    expect(state.pendingUtterances).toEqual([]);
  });

  it("PR の差し戻しが3回を超えたら question_to_human を登録する (PR-05)", async () => {
    let seq = 0;
    const { caps, posted } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => {
          seq += 1;
          return {
            items: [
              {
                seq,
                type: "artifact",
                task_id: "tsk_0123456789abcdef",
                lease_id: null,
                payload: { kind: "pr", ref: "sample-team/demo#7", to: "ci_failing" },
              },
            ],
          };
        },
      },
      ...emptyRoutes.slice(1),
    ]);
    const base = new Date("2026-11-27T00:00:00.000Z").getTime();
    for (let i = 0; i < 4; i++) {
      await wakeTick(caps, "https://hub.example", {}, new Date(base + i * 10 * 60_000));
    }
    const agendas = posted.filter((p) => p.url.includes("/v1/agenda"));
    expect(agendas.length).toBe(1);
    expect((agendas[0]?.body as { kind: string }).kind).toBe("question_to_human");
    expect(state.prRework["sample-team/demo#7"]).toBe(4);
  });

  it("タスクの PR の CI が通ったら要対応で起こし、task のない PR はお知らせにする", async () => {
    state.wakeQueue = emptyWakeQueue();
    const { caps, submitted } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [
            {
              seq: 951,
              type: "pr.ci",
              task_id: "tsk_0123456789abcdef",
              lease_id: null,
              payload: { ref: "sample-team/demo#30", ci: "passed", state: "open" },
            },
            {
              seq: 952,
              type: "pr.ci",
              task_id: null,
              lease_id: null,
              payload: { ref: "sample-team/demo#31", ci: "passed", state: "open" },
            },
          ],
        }),
      },
      ...emptyRoutes.slice(1),
    ]);
    const result = await wakeTick(caps, "https://hub.example");
    expect(result.woke).toBe(true);
    expect(submitted[0]).toContain(
      "sample-team/demo#30 の CI が通った（差分を確かめてマージ可を伝える）",
    );
    expect(submitted[0]).toContain("sample-team/demo#31 の CI が通った（task なし）");
  });

  it("PR-06: task_id のない PR と repo_changed はお知らせにして起こさず、次の起こしに添える", async () => {
    const { caps } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [
            {
              seq: 901,
              type: "artifact",
              task_id: null,
              lease_id: null,
              payload: { kind: "pr", ref: "sample-team/demo#11", to: "ci_failing" },
            },
          ],
        }),
      },
      ...emptyRoutes.slice(1),
    ]);
    const far = new Date(Date.now() + 100 * 24 * 60 * 60_000);
    const noWake = await wakeTick(caps, "https://hub.example", {}, far);
    expect(noWake.woke).toBe(false);
    expect(noWake.appended).toBe(1);

    const { caps: caps2 } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [
            {
              seq: 902,
              type: "project.repo_changed",
              task_id: null,
              lease_id: null,
              payload: { repo: "sample-team/demo", action: "renamed" },
            },
          ],
        }),
      },
      ...emptyRoutes.slice(1),
    ]);
    const woke = await wakeTick(
      caps2,
      "https://hub.example",
      {},
      new Date(far.getTime() + 10 * 60_000),
    );
    expect(woke.woke).toBe(false);
    expect(state.wakeQueue.items.map((e) => [e.key, e.category])).toEqual([
      ["pr:sample-team/demo#11:ci_failing", "info"],
      ["repo:sample-team/demo:changed", "info"],
    ]);
  });

  it("Unity のプロセスが8GBを超えたら、プロジェクトと量を含むお知らせにして起こさない", async () => {
    state.memoryCheckedAt = null;
    state.wakeQueue = emptyWakeQueue();
    const BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
    const { caps } = fakeCaps([
      {
        match: (u) => u.includes("/v1/hosts"),
        respond: () => ({
          items: [
            {
              id: "mac-a",
              start: "relay",
              labels: ["tool:claude"],
              enabled: true,
              config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-a" },
            },
          ],
        }),
      },
      ...emptyRoutes,
    ]);
    const withPs = {
      ...caps,
      processRun: async (argv: string[]) => ({
        exitCode: 0,
        stdout: argv.join(" ").includes("QT_PS")
          ? `QT_MEM=${16 * 1024 ** 3}\nQT_PS\n500 ${9 * 1024 * 1024} ${BIN} -projectPath /Users/user/Documents/GitHub/color-journal\n`
          : "",
        stderr: "",
      }),
    } as unknown as Caps;
    const out = await wakeTick(withPs, "https://hub.example");
    expect(out.woke).toBe(false);
    const item = state.wakeQueue.items.find((e) => e.key === "unity:mac-a:500:memory");
    expect(item?.category).toBe("info");
    expect(item?.text).toContain("/Users/user/Documents/GitHub/color-journal");
    expect(item?.text).toContain("9.0GB");
  });

  it("CN-08: Console の伝言を pick して [qt-wake] で起こし、pick 済みは起こさない", async () => {
    const msg = {
      id: "con_0123456789abcdef",
      action: "answer",
      ref: "agd_0123456789abcdef",
      text: "A案で",
      picked_at: null,
    };
    let picked = false;
    const { caps, submitted, posted } = fakeCaps([
      emptyRoutes[0] as Route,
      {
        match: (u, m) => u.includes("/v1/console/messages") && m === "GET",
        respond: () => ({ items: picked ? [] : [msg] }),
      },
      {
        match: (u, m) => u.includes("/pick") && m === "POST",
        respond: () => {
          picked = true;
          return { ...msg, picked_at: "2026-11-29T00:00:00.000Z" };
        },
      },
      ...emptyRoutes.slice(1),
    ]);
    const now = new Date("2026-11-29T00:00:00.000Z");
    const first = await wakeTick(caps, "https://hub.example", {}, now);
    expect(first.woke).toBe(true);
    expect(submitted[0]).toContain("[qt-wake]");
    expect(submitted[0]).toContain(
      "■ 人間\n- (con_0123456789abcdef) answer agd_0123456789abcdef A案で",
    );
    const picks = posted.filter(
      (p) => p.url.includes("/v1/console/messages/") && p.url.includes("/pick"),
    );
    expect(picks).toHaveLength(1);
    const second = await wakeTick(
      caps,
      "https://hub.example",
      {},
      new Date(now.getTime() + 10 * 60_000),
    );
    expect(second.woke).toBe(false);
    expect(submitted).toHaveLength(1);
  });

  it("見回り: 作業の1行と最後の動きは変わったときだけ lease へ PATCH する", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({ items: [{ id: "cloud", kind: "claude-cloud" }] }),
      },
    ];
    const { caps, patched } = fakeCaps(routes);
    let note = "Muse のスレッド: テストを書いています";
    let last = "2026-11-29T00:00:00.000Z";
    const deps = {
      getExecStatus: async () => ({ state: "working", note, last_activity_at: last }),
    };
    const base = Date.parse("2026-11-29T00:01:00.000Z");
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    const leasePatches = () => patched.filter((p) => p.url.includes("/v1/leases/"));
    expect(leasePatches()).toHaveLength(1);
    expect(leasePatches()[0]?.body).toEqual({
      activity_text: "テストを書いています",
      last_activity_at: last,
    });
    expect(state.execStatusCache[lease.id]?.activityText).toBe("テストを書いています");
    // 同じ内容なら送り直さない
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 120_000));
    expect(leasePatches()).toHaveLength(1);
    // 変わったら送る
    note = "画面を撮っています\n続き";
    last = "2026-11-29T00:03:00.000Z";
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 240_000));
    expect(leasePatches()).toHaveLength(2);
    expect(leasePatches()[1]?.body).toEqual({
      activity_text: "画面を撮っています",
      last_activity_at: last,
    });
  });

  it("leaseActivityFor: note が無い working では前回の1行を保ち、1行が変われば時刻を今にする", async () => {
    const { leaseActivityFor } = await import("../src/wake.js");
    const now = new Date("2026-11-29T00:10:00.000Z");
    expect(
      leaseActivityFor(
        { state: "working" },
        { activityText: "前回の作業", lastActivityAt: "2026-11-29T00:00:00.000Z" },
        now,
      ),
    ).toEqual({
      activity_text: "前回の作業",
      last_activity_at: "2026-11-29T00:00:00.000Z",
    });
    expect(
      leaseActivityFor({ state: "working", note: "x".repeat(200) }, undefined, now).activity_text,
    ).toHaveLength(120);
    expect(leaseActivityFor({ state: "working", note: "新しい作業" }, undefined, now)).toEqual({
      activity_text: "新しい作業",
      last_activity_at: now.toISOString(),
    });
  });

  it("FIX-43: 同じ lease が working → needs_input を2回繰り返したら2回とも起こす", async () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({ items: [{ id: "cloud", kind: "claude-cloud" }] }),
      },
    ];
    const { caps, submitted } = fakeCaps(routes);
    let current = "working";
    const deps = { getExecStatus: async () => ({ state: current }) };
    const base = Date.parse("2026-11-29T00:00:00.000Z");
    const min = 60_000;
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    current = "needs_input";
    // FIX-62: 1回見ただけでは起こさない。2回続けて見て初めて起こす
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * min));
    expect(submitted.length).toBe(0);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 12 * min));
    expect(submitted.length).toBe(1);
    current = "working";
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 20 * min));
    current = "needs_input";
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 30 * min));
    expect(submitted.length).toBe(1);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 32 * min));
    expect(submitted.length).toBe(2);
    expect(submitted[1]).toContain("needs_input");
  });

  it("qt-muse の時間切れはロック待ちの上限と1回分の和を下回らない", () => {
    expect(QT_MUSE_TIMEOUT_MS).toBeGreaterThanOrEqual(QT_MUSE_LOCK_WAIT_MS + QT_MUSE_RUN_MS);
    expect(QT_MUSE_RUN_MS).toBeGreaterThan(80_000);
  });

  it("終わった Muse の status は送るまで引かず、送ったら動くのを見るまで毎回引く。Muse 以外は毎回引く", async () => {
    const muse = {
      id: "lse_00000000000000aa",
      agent_id: "muse",
      project_id: "demo",
      task_id: "tsk_00000000000000aa",
    };
    const cloud = { ...muse, id: "lse_00000000000000bb", agent_id: "cloud" };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [muse, cloud] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({
          items: [
            { id: "muse", kind: "muse" },
            { id: "cloud", kind: "claude-cloud" },
          ],
        }),
      },
    ];
    const { caps } = fakeCaps(routes);
    const polled: string[] = [];
    const deps = {
      getExecStatus: async (lease: { id: string }) => {
        polled.push(lease.id);
        return { state: "finished" };
      },
    };
    const base = Date.parse("2026-11-29T00:00:00.000Z");
    const min = 60_000;
    await wakeTick(caps, "https://hub.example", deps, new Date(base));
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
    expect(polled.filter((id) => id === muse.id)).toHaveLength(1);
    expect(polled.filter((id) => id === cloud.id)).toHaveLength(2);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 60 * min));
    expect(polled.filter((id) => id === muse.id)).toHaveLength(1);
    noteSent(muse.id, new Date(base + 61 * min));
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 62 * min));
    expect(polled.filter((id) => id === muse.id)).toHaveLength(2);
    await wakeTick(caps, "https://hub.example", deps, new Date(base + 64 * min));
    expect(polled.filter((id) => id === muse.id)).toHaveLength(3);
  });

  describe("FIX-62: needs_input / failed は2回続けて見てから記録・通知する", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "cloud",
      project_id: "demo",
      task_id: "tsk_2b29a3cc636c4178",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({ items: [{ id: "cloud", kind: "claude-cloud" }] }),
      },
    ];
    const base = Date.parse("2026-11-29T00:00:00.000Z");
    const min = 60_000;
    const statusPosts = (posted: { body: Record<string, unknown> }[]) =>
      posted.filter((p) => p.body.type === "worker.status");

    it("needs_input を1回見ただけでは記録も通知もせず、2回続けば記録して起こす", async () => {
      const { caps, submitted, appended, posted } = fakeCaps(routes);
      let current = "working";
      const deps = { getExecStatus: async () => ({ state: current }) };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "working", source: "mod" },
      ]);
      current = "needs_input";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      // 1回だけ: worker.status は積まれず、経過の行も出ず、起こさない
      expect(statusPosts(posted)).toHaveLength(1);
      expect(appended.filter((l) => l.includes("needs_input"))).toHaveLength(0);
      expect(submitted).toHaveLength(0);
      expect(state.execStatusCache[lease.id]?.state).toBe("working");
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
      // 2回連続: 記録して起こす
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "working", source: "mod" },
        { state: "needs_input", source: "mod" },
      ]);
      expect(appended.filter((l) => l.includes("needs_input"))).toHaveLength(1);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("needs_input");
      expect(state.execStatusCache[lease.id]?.state).toBe("needs_input");
    });

    it("承認待ちは1回見た時点で記録して起こす", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      let approval = false;
      const deps = {
        getExecStatus: async () =>
          approval
            ? {
                state: "needs_input",
                approval_waiting: true,
                questions: ["承認待ち：許可しますか"],
              }
            : { state: "working" },
      };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      approval = true;
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      expect(statusPosts(posted)).toHaveLength(2);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("承認待ち");
      expect(state.execStatusCache[lease.id]?.approvalWaiting).toBe(true);
    });

    describe("承認カードの替わり", () => {
      const cardA = "甲の操作を許可しますか";
      const cardB = "乙の操作を許可しますか";
      const cardStatus = (card: string) => ({
        state: "needs_input",
        approval_waiting: true,
        permission_request: card,
        permission_chat_title: "許可待ちのサイドチャット",
        questions: [card],
      });

      it("working を見ずにカードが替わったら、新しいカードの本文で2回目を起こす", async () => {
        const { caps, submitted } = fakeCaps(routes);
        let current: { state: string } = { state: "working" };
        const deps = { getExecStatus: async () => current };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        current = cardStatus(cardA);
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toContain(cardA);
        current = cardStatus(cardB);
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 8 * min));
        expect(submitted).toHaveLength(2);
        expect(submitted[1]).toContain(cardB);
        expect(submitted[1]).not.toContain(cardA);
      });

      it("まだ届いていない控えのカードは、新しいカードの本文に置き換わる", async () => {
        const { caps, submitted } = fakeCaps(routes);
        let current: { state: string } = { state: "working" };
        const deps = { getExecStatus: async () => current };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        current = cardStatus(cardA);
        await rawWakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(submitted).toHaveLength(0);
        expect(state.wakeQueue.items.find((e) => e.action === "approval_waiting")?.text).toContain(
          cardA,
        );
        current = cardStatus(cardB);
        await rawWakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toContain(cardB);
        expect(submitted[0]).not.toContain(cardA);
      });

      it("同じカードを2回続けて見たら、起こしは1回だけ", async () => {
        const { caps, submitted } = fakeCaps(routes);
        let current: { state: string } = { state: "working" };
        const deps = { getExecStatus: async () => current };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        current = cardStatus(cardA);
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 8 * min));
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toContain(cardA);
      });

      it("いまのカードと違う控えは、送り出しの確かめでお知らせへ落とす", async () => {
        const { caps, submitted } = fakeCaps(routes);
        let current: { state: string } = { state: "working" };
        const deps = { getExecStatus: async () => current };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        current = cardStatus(cardA);
        await rawWakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: {
            ...state.execStatusCache[lease.id],
            approvalRequest: `許可待ちのサイドチャット\n${cardB}`,
          },
        };
        await flushWake(caps, "https://hub.example", { now: base + 3 * min });
        expect(submitted).toHaveLength(0);
        expect(state.wakeQueue.items.find((e) => e.action === "approval_waiting")?.category).toBe(
          "info",
        );
      });

      it("カードが替われば停滞を数え直し、同じカードのまま11分では止まりを起こす", async () => {
        const { caps, submitted } = fakeCaps(routes);
        let current = cardStatus(cardA);
        const deps = { getExecStatus: async () => current };
        const stillWakes = () => submitted.filter((t) => t.includes("分動いていません"));
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 11 * min));
        expect(stillWakes()).toHaveLength(1);
        expect(stillWakes()[0]).toContain("11 分動いていません");
        current = cardStatus(cardB);
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 12 * min));
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 21 * min));
        expect(stillWakes()).toHaveLength(1);
        expect(submitted.at(-1)).toContain(cardB);
      });
    });

    describe("自動で押してよい承認 (github への SSH)", () => {
      const githubCard =
        "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない";
      const approvalStatus = (card: string) => ({
        state: "needs_input",
        approval_waiting: true,
        permission_request: card,
        permission_chat_title: "許可待ちのサイドチャット",
        questions: [`承認待ち：サイドチャット「許可待ちのサイドチャット」で${card}`],
      });

      it("表に合えば「このサイトで常に許可」を押し、Hub の出来事を1件書いて起こさない", async () => {
        const { caps, submitted, posted } = fakeCaps(routes);
        let approval = false;
        const pressed: unknown[] = [];
        const deps = {
          getExecStatus: async () => (approval ? approvalStatus(githubCard) : { state: "working" }),
          approveAutoExec: async (_lease: unknown, rule: unknown) => {
            pressed.push(rule);
            return {
              chat_title: "許可待ちのサイドチャット",
              card_kind: "ssh-github-port-22",
              button: "このサイトで常に許可",
            };
          },
        };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        approval = true;
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(pressed).toEqual([
          {
            id: "ssh-github-port-22",
            request:
              "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。",
            button: "このサイトで常に許可",
          },
        ]);
        // Hub の出来事は自動承認の1件だけ (worker.status の needs_input は書かない)
        const events = posted.filter((p) => p.url.includes("/v1/events"));
        const auto = events.filter(
          (p) =>
            (p.body.payload as { action?: string } | undefined)?.action ===
            "permission_auto_approved",
        );
        expect(auto).toHaveLength(1);
        expect(auto[0]?.body).toMatchObject({
          type: "lease.watch",
          lease_id: lease.id,
          task_id: lease.task_id,
          payload: {
            action: "permission_auto_approved",
            rule: "ssh-github-port-22",
            card_kind: "ssh-github-port-22",
            button: "このサイトで常に許可",
            permission_request: githubCard,
            permission_chat_title: "許可待ちのサイドチャット",
          },
        });
        expect((auto[0]?.body.payload as { detail: string }).detail).toContain(
          "サイドチャット「許可待ちのサイドチャット」",
        );
        expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
          { state: "working", source: "mod" },
        ]);
        // Conductor の起こしには出ない (working のお知らせだけが控えに残る)
        expect(submitted).toHaveLength(0);
        expect(
          state.wakeQueue.items.filter(
            (item) => item.action === "approval_waiting" || item.text.includes("SSH経由"),
          ),
        ).toHaveLength(0);
        // 走査の控えから同じ求めがもう一度返っても、押し直さず起こさない
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
        expect(pressed).toHaveLength(1);
        expect(submitted).toHaveLength(0);
      });

      it("Cloudflare の execute など表に無い求めは押さずに起こしに出す", async () => {
        const { caps, submitted, posted } = fakeCaps(routes);
        let approval = false;
        let presses = 0;
        const card =
          "Muse に Cloudflare で execute を実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない";
        const deps = {
          getExecStatus: async () => (approval ? approvalStatus(card) : { state: "working" }),
          approveAutoExec: async () => {
            presses += 1;
            return { chat_title: null };
          },
        };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        approval = true;
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(presses).toBe(0);
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toContain("Cloudflare で execute");
        expect(
          posted.filter(
            (p) =>
              (p.body.payload as { action?: string } | undefined)?.action ===
              "permission_auto_approved",
          ),
        ).toHaveLength(0);
      });

      it("自動承認の失敗で理由つきのイベントが Hub に送られ、同じ求めを 10 分後の見回りで再び試す", async () => {
        const { caps, submitted, posted } = fakeCaps(routes);
        let approval = false;
        let presses = 0;
        const deps = {
          getExecStatus: async () => (approval ? approvalStatus(githubCard) : { state: "working" }),
          approveAutoExec: async (): Promise<{ chat_title: string | null }> => {
            presses += 1;
            throw new Error("このサイトで常に許可のボタンが見つかりません");
          },
        };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        approval = true;
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(presses).toBe(1);
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toContain("SSH経由でgithub");
        const failedEvents = () =>
          posted.filter(
            (p) =>
              (p.body.payload as { action?: string } | undefined)?.action ===
              "permission_auto_approval_failed",
          );
        expect(failedEvents()).toHaveLength(1);
        expect(failedEvents()[0]?.body).toMatchObject({
          type: "lease.watch",
          lease_id: lease.id,
          task_id: lease.task_id,
          payload: {
            action: "permission_auto_approval_failed",
            rule: "ssh-github-port-22",
            button: "このサイトで常に許可",
            reason: "このサイトで常に許可のボタンが見つかりません",
            permission_request: githubCard,
            permission_chat_title: "許可待ちのサイドチャット",
          },
        });
        expect((failedEvents()[0]?.body.payload as { detail: string }).detail).toContain(
          "このサイトで常に許可のボタンが見つかりません",
        );
        // 10 分たつまでは押し直さない
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 10 * min));
        expect(presses).toBe(1);
        expect(submitted).toHaveLength(1);
        expect(failedEvents()).toHaveLength(1);
        // 失敗から 10 分後の見回りで再び試し、失敗の理由もまた残す
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 12 * min));
        expect(presses).toBe(2);
        expect(submitted).toHaveLength(1);
        expect(failedEvents()).toHaveLength(2);
      });

      it("自動承認の再試行で押せれば、許可のイベントを書いて起こし直さない", async () => {
        const { caps, submitted, posted } = fakeCaps(routes);
        let approval = false;
        let presses = 0;
        const deps = {
          getExecStatus: async () => (approval ? approvalStatus(githubCard) : { state: "working" }),
          approveAutoExec: async (): Promise<{ chat_title: string | null }> => {
            presses += 1;
            if (presses === 1) {
              throw new Error("自動で押してよい表に無い承認なので押しません");
            }
            return { chat_title: "許可待ちのサイドチャット" };
          },
        };
        await wakeTick(caps, "https://hub.example", deps, new Date(base));
        approval = true;
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
        expect(presses).toBe(1);
        expect(submitted).toHaveLength(1);
        await wakeTick(caps, "https://hub.example", deps, new Date(base + 12 * min));
        expect(presses).toBe(2);
        expect(submitted).toHaveLength(1);
        const actions = posted
          .filter((p) => p.url.includes("/v1/events"))
          .map((p) => (p.body.payload as { action?: string } | undefined)?.action);
        expect(actions).toContain("permission_auto_approval_failed");
        expect(actions).toContain("permission_auto_approved");
      });
    });

    it("working へ戻る揺れは数え直しになり、経過に残らない", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      let current = "working";
      const deps = { getExecStatus: async () => ({ state: current }) };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      current = "needs_input";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      current = "working";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
      current = "needs_input";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 6 * min));
      // 揺れのあとの1回目なので、まだ記録も通知もしない
      expect(statusPosts(posted)).toHaveLength(1);
      expect(submitted).toHaveLength(0);
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 8 * min));
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "working", source: "mod" },
        { state: "needs_input", source: "mod" },
      ]);
      expect(submitted).toHaveLength(1);
    });

    it("failed も2回続けて見てから記録・通知する", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      let current = "working";
      const deps = { getExecStatus: async () => ({ state: current }) };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      current = "failed";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      expect(statusPosts(posted)).toHaveLength(1);
      expect(submitted).toHaveLength(0);
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "working", source: "mod" },
        { state: "failed", source: "mod" },
      ]);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("failed");
    });

    it("見回りの間に動いて報告し直した finished は、working と新しい報告を記録して起こす", async () => {
      const { caps, appended, posted, patched } = fakeCaps(routes);
      const head = "あ".repeat(200);
      let report = { status: "needs_input", summary: `${head}前の段` };
      const deps = { getExecStatus: async () => ({ state: "finished", report }) };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      expect(statusPosts(posted)).toHaveLength(1);
      // 同じ報告のままなら何も積まない
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      expect(statusPosts(posted)).toHaveLength(1);
      report = { status: "needs_input", summary: `${head}新しい段` };
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 4 * min));
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "finished", source: "mod", report_status: "needs_input", deliverables: [] },
        { state: "working", source: "mod" },
        { state: "finished", source: "mod", report_status: "needs_input", deliverables: [] },
      ]);
      // 2回目の報告も起こしに積む (finished は同じ状態でも、見た報告の印を外して積み直す)
      expect(appended.filter((l) => l.includes("→ finished"))).toHaveLength(2);
      // Console の最後の動きは、working を見なくても新しい報告を見た時に進む
      const activity = patched.filter((p) => p.url.includes(`/v1/leases/${lease.id}`));
      expect(activity.at(-1)?.body.last_activity_at).toBe(new Date(base + 4 * min).toISOString());
      const queued = state.wakeQueue.items.find(
        (e) => e.kind === "worker" && e.ref === lease.id && e.action === "finished",
      );
      expect(queued?.text).toContain("報告 needs_input");
      expect(queued?.recheck?.reportKey).toBeDefined();
    });

    it("finished は1回見ただけで記録・通知する", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      let current = "working";
      const deps = { getExecStatus: async () => ({ state: current }) };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      current = "finished";
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 2 * min));
      expect(statusPosts(posted).map((p) => p.body.payload)).toEqual([
        { state: "working", source: "mod" },
        { state: "finished", source: "mod" },
      ]);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("finished");
    });
  });

  describe("Muse 側の応答エラー (mod が自分で続きを頼む)", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "muse-web",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({ items: [{ id: "muse-web", kind: "muse" }] }),
      },
    ];
    const base = Date.parse("2026-11-30T00:00:00.000Z");
    const min = 60_000;
    const errorStatus = {
      state: "needs_input",
      questions: [`${MUSE_ERROR_MESSAGE}: 回答中に問題が発生しました。もう一度お試しください。`],
    };

    it("エラーを見たら起こさずに続きを頼み、3回続いたときだけ起こす", async () => {
      const { caps, submitted } = fakeCaps(routes);
      const sent: string[] = [];
      const deps = {
        getExecStatus: async () => errorStatus,
        sendExec: async (_lease: unknown, text: string) => {
          sent.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      expect(sent).toEqual([MUSE_ERROR_RETRY_TEXT]);
      expect(sent[0]).toBe("前の応答がエラーで途切れました。続きから進めてください");
      expect(submitted).toHaveLength(0);
      await tick(4);
      expect(sent).toHaveLength(MUSE_ERROR_WAKE_COUNT - 1);
      expect(submitted).toHaveLength(0);
      const third = await tick(8);
      expect(sent).toHaveLength(MUSE_ERROR_WAKE_COUNT - 1);
      expect(third.woke).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("応答エラーが 3 回続いています");
      expect(submitted[0]).toContain("回答中に問題が発生しました");
    });

    it("エラーから回復したら数え直しになる", async () => {
      const { caps, submitted } = fakeCaps(routes);
      const sent: string[] = [];
      let current: { state: string; questions?: string[] } = errorStatus;
      const deps = {
        getExecStatus: async () => current,
        sendExec: async (_lease: unknown, text: string) => {
          sent.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      current = { state: "working" };
      await tick(10);
      expect(state.museErrorRetries[lease.id]).toBeUndefined();
      current = errorStatus;
      await tick(20);
      expect(sent).toHaveLength(2);
      expect(submitted).toHaveLength(0);
    });

    it("許可のカードの通知には、求めている内容の文が入る", async () => {
      const { caps, submitted } = fakeCaps(routes);
      const card = "Muse にこのファイルをアップロードして公開リンクを作成を許可しますか？";
      let current = "working";
      const deps = {
        getExecStatus: async () =>
          current === "working"
            ? { state: "working" }
            : { state: "needs_input", questions: [card] },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      current = "needs_input";
      await tick(10);
      // FIX-62: 2回続けて見てから起こす
      await tick(12);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("needs_input");
      expect(submitted[0]).toContain(card);
    });
  });

  describe("人間の訂正・苦情 (rule_candidate)", () => {
    it("拾った訂正があれば意図と原因を考えるよう起こし、同じものでは二度起こさない", async () => {
      const agenda = [
        { id: "agd_1111111111111111", kind: "rule_candidate", content: "終わったタスクが見えない" },
        { id: "agd_2222222222222222", kind: "question_to_human", content: "どちらにしますか" },
      ];
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/agenda") && m === "GET",
          respond: () => ({ items: agenda }),
        },
      ]);
      const base = Date.parse("2026-11-30T00:00:00.000Z");
      await wakeTick(caps, "https://hub.example", {}, new Date(base));
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain(
        "■ 要対応\n- 人間の訂正・苦情 agd_1111111111111111：終わったタスクが見えない",
      );
      expect(submitted[0]).not.toContain("agd_2222222222222222");
      await wakeTick(caps, "https://hub.example", {}, new Date(base + 10 * 60_000));
      expect(submitted).toHaveLength(1);
    });

    it("控えに積んだ後に閉じた訂正は、次に届けるときに出さない", async () => {
      let open = true;
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/agenda") && m === "GET",
          respond: () => ({
            items: open
              ? [{ id: "agd_3333333333333333", kind: "rule_candidate", content: "閉じた" }]
              : [],
          }),
        },
      ]);
      // 1 回目は送れず控えに残る (Conductor が受け取れなかった)
      let busy = true;
      const busyCaps = {
        ...caps,
        promptSubmit: async (text: string) => {
          if (busy) throw new Error("busy");
          submitted.push(text);
        },
      } as Caps;
      const base = Date.parse("2026-11-30T00:00:00.000Z");
      await wakeTick(busyCaps, "https://hub.example", {}, new Date(base)).catch(() => undefined);
      expect(submitted).toHaveLength(0);
      open = false;
      busy = false;
      await wakeTick(busyCaps, "https://hub.example", {}, new Date(base + 10 * 60_000));
      expect(submitted.join("\n")).not.toContain("agd_3333333333333333");
    });
  });

  describe("動かない lease (状態・エージェントを問わず 10 分)", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "muse-web",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    const routes: Route[] = [
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/leases") && m === "GET",
        respond: () => ({ items: [lease] }),
      },
      {
        match: (u, m) => u.includes("/v1/agents") && m === "GET",
        respond: () => ({ items: [{ id: "muse-web", kind: "muse" }] }),
      },
    ];
    const base = Date.parse("2026-11-29T00:00:00.000Z");
    const min = 60_000;

    it("急かせない working は30分まで待ってから起こし、同じ停滞で1時間は重ねず、変われば数え直す", async () => {
      expect(LEASE_STILL_MS).toBe(10 * min);
      const { caps, submitted } = fakeCaps(routes);
      let note = "Muse のスレッド: ビルドを実行中";
      const deps = { getExecStatus: async () => ({ state: "working", note }) };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(9);
      await tick(10);
      expect(submitted.length).toBe(0);
      await tick(31);
      expect(submitted.length).toBe(1);
      expect(submitted[0]).toContain(
        "lse_0123456789abcdef（muse-web）が 31 分動いていません（working）：ビルドを実行中",
      );
      await tick(50);
      expect(submitted.length).toBe(1);
      note = "Muse のスレッド: テストを実行中";
      await tick(51);
      await tick(81);
      expect(submitted.length).toBe(1);
      await tick(82);
      expect(submitted.length).toBe(2);
    });

    it("初めて見た Muse の working は古い最後の動きでもすぐ急かさない", async () => {
      const { caps, submitted } = fakeCaps(routes);
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: 作業中です",
          last_activity_at: new Date(base - 40 * min).toISOString(),
          stop_visible: false,
          busy: false,
          thread_open_items: 0,
        }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      expect(nudged).toHaveLength(0);
      expect(submitted).toHaveLength(0);
    });

    it("パネル由来の note は他のスレッドの動きで変わっても数え直しにならず、起こす文にも混ざらない", async () => {
      const { caps, submitted } = fakeCaps(routes);
      // 旧いアダプターが返すパネルの note: 中身は他のスレッドの項目のコマンド
      let note = "Muse のパネル: 編集中 / proc_aaa を実行中";
      const deps = { getExecStatus: async () => ({ state: "working", note }) };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      // 他のスレッドが動いてパネルの文が変わる
      note = "Muse のパネル: 編集中 / cd ~/workspace/other && sed …";
      await tick(5);
      await tick(9);
      expect(submitted.length).toBe(0);
      await tick(10);
      expect(submitted.length).toBe(0);
      await tick(31);
      expect(submitted.length).toBe(1);
      expect(submitted[0]).toContain("31 分動いていません");
      expect(submitted[0]).not.toContain("cd ~/workspace/other");
      expect(submitted[0]).not.toContain("proc_aaa");
    });

    it("急かせるときは5分で mod が作業を止めずに急かし、急かしても5分動かなければ Conductor を起こす", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      const sent: string[] = [];
      const nudged: string[] = [];
      let note = "Muse のスレッド: ログ確認中";
      const deps = {
        // 作業中でないと判定できる信号 (照合できた未完了項目も無い) ときだけ5分で急かす
        getExecStatus: async () => ({
          state: "working",
          note,
          stop_visible: false,
          busy: false,
          thread_open_items: 0,
        }),
        sendExec: async (_lease: unknown, text: string) => {
          sent.push(text);
        },
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(4);
      expect(nudged).toHaveLength(0);
      await tick(5);
      expect(nudged).toHaveLength(1);
      expect(nudged[0]).toContain("5分変わらないので、見回りに来ました。作業は止めていません");
      expect(sent).toHaveLength(0);
      expect(submitted).toHaveLength(0);
      await tick(9);
      expect(submitted).toHaveLength(0);
      await tick(10);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("10 分動いていません（working・mod が急かしても動きません）");
      expect(nudged).toHaveLength(1);
      // 急かしと起こしは lease の出来事に残し、Console の経過に出す
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch.map((p) => (p.body.payload as { action: string }).action)).toEqual([
        "nudge",
        "wake",
      ]);
      // 急かして動き出せば数え直し、次の停滞でまた急かす。30分のうちに2回急かしたら Conductor を起こす
      note = "Muse のスレッド: テストを実行中";
      await tick(11);
      await tick(15);
      expect(nudged).toHaveLength(1);
      await tick(16);
      expect(nudged).toHaveLength(2);
      expect(submitted).toHaveLength(2);
      expect(submitted[1]).toContain("30分のうちに2回急かしました");
      const actions = posted
        .filter((p) => p.body.type === "lease.watch")
        .map((p) => (p.body.payload as { action: string }).action);
      expect(actions.slice(-2)).toEqual(["nudge", "nudge_repeated"]);
      // 30分あけて急かしたものは繰り返しに数えない
      note = "Muse のスレッド: 録画を実行中";
      await tick(47);
      await tick(52);
      expect(nudged).toHaveLength(3);
      expect(submitted).toHaveLength(2);
    });

    it("経過がコマンドの実行中を示す間は、5分では急かさず20分でコマンドを止めずに急かし、そのコマンドを記録に残す", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      const interrupted: string[] = [];
      const note =
        "Muse のスレッド: ビルドを流します / 表示: ビルド確認を実行中 / 経過: 作業中… → \u2068\u2068Build.bat UltraRealFPSEditor Win64 Development\u2069を実行しています\u2069は実行中です。";
      const deps = {
        getExecStatus: async () => ({ state: "working", note }),
        sendExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
        nudgeExec: async (_lease: unknown, text: string) => {
          interrupted.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(5);
      await tick(10);
      await tick(19);
      expect(nudged).toHaveLength(0);
      expect(submitted).toHaveLength(0);
      await tick(20);
      expect(nudged).toHaveLength(1);
      expect(nudged[0]).toContain("コマンドの実行が20分続いていますが、止めていません");
      expect(interrupted).toHaveLength(0);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect((watch[0]?.body.payload as { detail: string }).detail).toBe(
        "20 分動かず、コマンドを止めずに急かした（実行中: Build.bat UltraRealFPSEditor Win64 Development）",
      );
      // 急かしてもコマンドが続けば、止めるかどうかは Conductor が決める
      await tick(24);
      expect(submitted).toHaveLength(0);
      await tick(25);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("mod が急かしても動きません");
      expect(interrupted).toHaveLength(0);
    });

    it("runningCommand は経過の最後の行が実行中のときだけコマンドを返す", () => {
      expect(
        runningCommand(
          "Muse のスレッド: x / 経過: 作業中… → \u2068\u2068sleep 110; tail log\u2069を実行しています\u2069は実行中です。",
        ),
      ).toBe("sleep 110; tail log");
      expect(
        runningCommand(
          "Muse のスレッド: x / 経過: \u2068\u2068sleep 110\u2069を実行しています\u2069は実行中です。 → ログを読んでいます",
        ),
      ).toBeNull();
      expect(runningCommand("Muse のスレッド: x / 表示: 編集中")).toBeNull();
    });

    it("停止ボタンが見える間は12分発言が無くても止めずに待ち、urge_deferred は1回だけ、30分を超えたら急かす", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      const sent: string[] = [];
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: 検証の終わりを待っています / 表示: リンク済み",
          stop_visible: true,
          busy: false,
          panel_status: "リンク済み",
          last_message_head: "検証の終わりを待っています",
        }),
        sendExec: async (_lease: unknown, text: string) => {
          sent.push(text);
        },
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(12);
      expect(nudged).toHaveLength(0);
      expect(sent).toHaveLength(0);
      expect(submitted).toHaveLength(0);
      const deferred = posted.filter((p) => p.body.type === "worker.urge_deferred");
      expect(deferred).toHaveLength(1);
      expect(deferred[0]?.body.lease_id).toBe(lease.id);
      expect(deferred[0]?.body.payload).toEqual({
        lease_id: lease.id,
        stop_visible: true,
        busy: false,
        panel_status: "リンク済み",
        panel_state: null,
        last_message_head: "検証の終わりを待っています",
        thread_open_items: null,
        panel_active_last: null,
        silent_minutes: 12,
      });
      await tick(14);
      await tick(30);
      expect(posted.filter((p) => p.body.type === "worker.urge_deferred")).toHaveLength(1);
      expect(nudged).toHaveLength(0);
      await tick(31);
      expect(nudged).toHaveLength(1);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch).toHaveLength(1);
      expect(watch[0]?.body.payload).toMatchObject({
        action: "nudge",
        stop_visible: true,
        busy: false,
        panel_status: "リンク済み",
        last_message_head: "検証の終わりを待っています",
        silent_minutes: 31,
      });
    });

    it("panel が作業中表示 (busy) の間も止めずに待ち、urge_deferred に信号を残す", async () => {
      const { caps, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: ビルド中です / 表示: ビルドを実行中",
          stop_visible: false,
          busy: true,
          panel_status: "ビルドを実行中",
          last_message_head: "ビルド中です",
        }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(12);
      await tick(20);
      expect(nudged).toHaveLength(0);
      const deferred = posted.filter((p) => p.body.type === "worker.urge_deferred");
      expect(deferred).toHaveLength(1);
      expect(deferred[0]?.body.payload).toMatchObject({
        stop_visible: false,
        busy: true,
        panel_status: "ビルドを実行中",
        silent_minutes: 12,
      });
    });

    it("停止ボタンも busy も false で照合できた未完了項目も無ければ、止めずに急かし nudge に信号を残す", async () => {
      const { caps, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: ログ確認中 / 表示: リンク済み",
          stop_visible: false,
          busy: false,
          panel_status: "リンク済み",
          last_message_head: "ログ確認中",
          thread_open_items: 0,
          panel_active_last: null,
        }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(12);
      expect(nudged).toHaveLength(1);
      expect(posted.filter((p) => p.body.type === "worker.urge_deferred")).toHaveLength(0);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch[0]?.body.payload).toMatchObject({
        action: "nudge",
        stop_visible: false,
        busy: false,
        panel_status: "リンク済み",
        last_message_head: "ログ確認中",
        silent_minutes: 12,
      });
    });

    it("作業中か判定できなければ30分まで急かさずに待ち、超えたら止めずに急かして信号を null で残す", async () => {
      const { caps, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: ログ確認中",
          stop_visible: null,
          busy: null,
          panel_status: null,
          last_message_head: null,
        }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(12);
      await tick(30);
      expect(nudged).toHaveLength(0);
      expect(posted.filter((p) => p.body.type === "worker.urge_deferred")).toHaveLength(1);
      await tick(31);
      expect(nudged).toHaveLength(1);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch[0]?.body.payload).toMatchObject({
        action: "nudge",
        stop_visible: null,
        busy: null,
        panel_status: null,
        last_message_head: null,
        thread_open_items: null,
        panel_active_last: null,
        silent_minutes: 31,
      });
    });

    it("panel_state unknown は急かしを早めも遅らせもせず、会話の変化だけで数え直す", async () => {
      const { caps, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      let note = "Muse のスレッド: 自分: 指示書";
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note,
          stop_visible: false,
          busy: null,
          panel_status: "unknown",
          panel_state: "unknown" as const,
          last_message_head: "自分: 指示書",
          thread_open_items: null,
          panel_active_last: "別のコマンドを実行していますは実行中です。",
        }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(4);
      expect(nudged).toHaveLength(0);
      note = "Muse のスレッド: 作業を始めました";
      await tick(4);
      await tick(8);
      expect(nudged).toHaveLength(0);
      await tick(9);
      expect(nudged).toHaveLength(1);
      expect(posted.filter((p) => p.body.type === "worker.urge_deferred")).toHaveLength(0);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch[0]?.body.payload).toMatchObject({
        action: "nudge",
        panel_status: "unknown",
        panel_state: "unknown",
        thread_open_items: null,
        panel_active_last: null,
        silent_minutes: 5,
      });
      expect(JSON.stringify(watch)).not.toContain("別のコマンド");
    });

    it("照合できた未完了項目がある間は、停止ボタンも busy も false でも30分まで急かさない", async () => {
      const { caps, posted } = fakeCaps(routes);
      const nudged: string[] = [];
      const deps = {
        // 2026-12-12 実測の形: 長いコマンド実行中は stop_visible:false、busy:false、
        // panel は「リンク済み」で、照合できた項目だけが実行中を示す
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: 自分: sleep を実行してください / 表示: リンク済み / 経過: 進行中 → sleep 360 を実行していますは実行中です。",
          stop_visible: false,
          busy: false,
          panel_status: "リンク済み",
          last_message_head: "自分: sleep を実行してください",
          thread_open_items: 1,
          panel_active_last: "sleep 360 を実行していますは実行中です。",
        }),
        sendExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(6);
      await tick(12);
      await tick(30);
      expect(nudged).toHaveLength(0);
      const deferred = posted.filter((p) => p.body.type === "worker.urge_deferred");
      expect(deferred).toHaveLength(1);
      expect(deferred[0]?.body.payload).toMatchObject({
        stop_visible: false,
        busy: false,
        thread_open_items: 1,
        panel_active_last: "sleep 360 を実行していますは実行中です。",
      });
      await tick(31);
      expect(nudged).toHaveLength(1);
    });

    it("急かしが届かなければ急かしたことにせず、Conductor を起こして次の見回りで送り直す", async () => {
      const { caps, submitted, posted } = fakeCaps(routes);
      let tries = 0;
      const deps = {
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: ログ確認中",
          stop_visible: false,
          busy: false,
          thread_open_items: 0,
        }),
        sendExec: async () => undefined,
        nudgeExec: async () => {
          tries++;
          throw new Error("qt-muse の返信が Muse に届きませんでした: busy");
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(5);
      expect(tries).toBe(1);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain(
        "届きませんでした（qt-muse の返信が Muse に届きませんでした: busy）",
      );
      await tick(6);
      expect(tries).toBe(2);
      expect(submitted).toHaveLength(1);
      const watch = posted.filter((p) => p.body.type === "lease.watch");
      expect(watch.map((p) => (p.body.payload as { action: string }).action)).toEqual([
        "nudge_failed",
      ]);
    });

    it("承認の求めが出ていて急かしが届かなければ、承認で答えるよう起こす", async () => {
      const { caps, submitted } = fakeCaps(routes);
      const deps = {
        // 2026-12-12 実測の形: パネルは「承認が必要です」・busy で、急かしの文は
        // 承認カードに止められて30秒たっても会話に現れない
        getExecStatus: async () => ({
          state: "working",
          note: "Muse のスレッド: OpenRouter のアカウント作成を進めています / 表示: 承認が必要です",
          stop_visible: false,
          busy: true,
          panel_status: "承認が必要です",
          thread_open_items: 1,
        }),
        sendExec: async () => undefined,
        nudgeExec: async () => {
          throw new Error(
            "qt-muse の返信が Muse に届きませんでした: 送った文が 30 秒たっても会話に現れません",
          );
        },
      };
      const tick = (atMin: number) =>
        wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
      await tick(0);
      await tick(31);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("承認の求めが出ていて急かしの文が届きませんでした");
      expect(submitted[0]).toContain("qt_exec_send(approve: true) で答える");
      expect(submitted[0]).toContain("どのスレッドの求めかはパネルの表示だけでは分からない");
    });

    it("muse 以外は急かさずに10分で起こし、working 以外 (finished) も10分で起こす", async () => {
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [{ ...lease, agent_id: "cloud" }] }),
        },
        {
          match: (u, m) => u.includes("/v1/agents") && m === "GET",
          respond: () => ({ items: [{ id: "cloud", kind: "claude-cloud" }] }),
        },
      ]);
      const nudged: string[] = [];
      const deps = {
        getExecStatus: async () => ({ state: "working", note: "Muse のスレッド: 編集中" }),
        nudgeExec: async (_lease: unknown, text: string) => {
          nudged.push(text);
        },
      };
      await wakeTick(caps, "https://hub.example", deps, new Date(base));
      await wakeTick(caps, "https://hub.example", deps, new Date(base + 20 * min));
      expect(nudged).toHaveLength(0);
      expect(submitted.filter((t) => t.includes("20 分動いていません（working）"))).toHaveLength(1);

      const again = fakeCaps(routes);
      const idleDeps = {
        getExecStatus: async () => ({ state: "finished", note: "Muse のスレッド: 編集中" }),
      };
      // 同じ lease の id なので、上の停滞と見分けられるよう時刻をずらす
      await wakeTick(again.caps, "https://hub.example", idleDeps, new Date(base + 100 * min));
      await wakeTick(again.caps, "https://hub.example", idleDeps, new Date(base + 120 * min));
      expect(
        again.submitted.filter((t) => t.includes("20 分動いていません（finished）")),
      ).toHaveLength(1);
    });
  });

  describe("WK-09: セッション開始時の起床", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "muse-web",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
    };
    it("active な lease があれば1回だけ起こし、id・agent・題名が入る。5分の間隔は掛けない", async () => {
      const { caps, submitted } = fakeCaps([
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
        {
          match: (u, m) => u.includes("/v1/agents") && m === "GET",
          respond: () => ({ items: [{ id: "muse-web", name: "Muse (Web)" }] }),
        },
        {
          match: (u, m) => u.includes("/v1/tasks/") && m === "GET",
          respond: () => ({ id: lease.task_id, title: "Console を見やすくする" }),
        },
        {
          match: (u) => u.includes("/v1/summary"),
          respond: () => ({
            tasks_by_status: {},
            active_leases: [lease],
            prs_needing_attention: [],
            agenda: { open_questions: 0, due: [{ id: "agd_1", content: "判断をお願いします" }] },
            pools: [],
          }),
        },
      ]);
      // 直前に起きたばかりでも (最短 5 分の間隔の内でも) 起こす
      state.wakeQueue.lastWakeAt = Date.now();
      const woke = await wakeOnSessionStart(caps, "https://hub.example");
      expect(woke).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatch(
        /^\[qt-wake\] #1 起動し直し\n■ 起動し直し\n- 起動し直しました。続きを進めてください/,
      );
      expect(submitted[0]).toContain("lse_0123456789abcdef");
      expect(submitted[0]).toContain("Muse (Web)");
      expect(submitted[0]).toContain("Console を見やすくする");
      expect(submitted[0]).toContain("判断をお願いします");
    });

    it("起動し直す前に報告して止まっている Worker を、起動し直しの起こしに Worker の項として載せる", async () => {
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
      ]);
      const woke = await wakeOnSessionStart(caps, "https://hub.example", {
        getExecStatus: async () => ({
          state: "needs_input",
          questions: ["サインインを待っています"],
        }),
      });
      expect(woke).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("■ Worker");
      expect(submitted[0]).toContain(
        "lse_0123456789abcdef（muse-web） needs_input：サインインを待っています",
      );
    });

    it("status を引いている間に閉じた lease は起動し直しの一覧に載せない", async () => {
      let leaseCalls = 0;
      const { caps, submitted } = fakeCaps([
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: ++leaseCalls === 1 ? [lease] : [] }),
        },
        ...emptyRoutes,
      ]);
      await wakeOnSessionStart(caps, "https://hub.example", {
        getExecStatus: async () => ({ state: "working" }),
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).not.toContain(lease.id);
    });

    it("Worker へ送ったら状態の控えは古い finished のままにしない", () => {
      state.execStatusCache = { lse_a: { state: "finished", reportKey: "done:x" } };
      noteSent("lse_a", new Date("2026-12-12T00:00:00Z"));
      expect(state.execStatusCache.lse_a?.state).toBe("working");
      expect(state.execStatusCache.lse_a?.observedAt).toBe(Date.parse("2026-12-12T00:00:00Z"));
    });

    it("起動し直したとき作業中の Worker は、Worker の項に載せない", async () => {
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
      ]);
      await wakeOnSessionStart(caps, "https://hub.example", {
        getExecStatus: async () => ({ state: "working" }),
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).not.toContain("■ Worker");
    });

    it("どのホストで起きたかを知らせに入れる", async () => {
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [] }),
        },
      ]);
      const onWinA = {
        ...caps,
        selfHost: async () => ({ relayHost: "win-a", hostname: "win-a" }),
      } as unknown as Caps;
      expect(await wakeOnSessionStart(onWinA, "https://hub.example")).toBe(true);
      expect(submitted[0]).toMatch(
        /- 起動し直しました。続きを進めてください\n {2}この Conductor は win-a で動いています/,
      );
    });

    it("lease も期限の agenda も無くても起こし、after-restart.md は廃止したので読まない・消さない", async () => {
      const { caps, submitted } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [] }),
        },
      ]);
      const files: Record<string, string> = {
        "/home/t/.local/share/quartetto/after-restart.md": "書類フォルダが読めるかを確かめる",
      };
      const removed: string[] = [];
      const withFs = {
        ...caps,
        processRun: async (argv: string[]) => {
          if (argv[0] === "printenv") return { exitCode: 0, stdout: "/home/t\n", stderr: "" };
          if (argv[0] === "rm") removed.push(argv[argv.length - 1] ?? "");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        fsRead: async (path: string) => {
          const v = files[path];
          if (v === undefined) throw new Error("ENOENT");
          return v;
        },
        sessionRoot: () => "/repo",
      } as unknown as Caps;
      expect(await wakeOnSessionStart(withFs, "https://hub.example")).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("- 起動し直しました");
      expect(submitted[0]).not.toContain("書類フォルダが読めるかを確かめる");
      expect(submitted[0]).toContain("作業コピー /repo を読めません");
      expect(removed).toEqual([]);
    });
  });

  describe("同じ変化を2つの出どころから拾わない", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "mac-a",
      project_id: "demo",
      task_id: null,
    };
    it.each(["finished", "failed"])(
      "Runner が lease を返却しても %s を一度だけ通知する",
      async (status) => {
        const { caps, submitted } = fakeCaps([
          {
            match: (u, m) => u.includes("/v1/events") && m === "GET",
            respond: () => ({
              items: [
                {
                  seq: 1,
                  type: "worker.status",
                  task_id: null,
                  lease_id: lease.id,
                  payload: { source: "runner", state: status },
                },
              ],
            }),
          },
          ...emptyRoutes.slice(1),
          {
            match: (u, m) => u.includes("/v1/leases") && m === "GET",
            respond: () => ({ items: [] }),
          },
        ]);
        const base = Date.parse("2026-12-01T00:00:00.000Z");
        await rawWakeTick(caps, "https://hub.example", {}, new Date(base));
        await rawWakeTick(caps, "https://hub.example", {}, new Date(base + 10_000));
        expect(state.wakeQueue.items).toMatchObject([{ action: status, category: "attention" }]);
        await flushWake(caps, "https://hub.example", { now: base + 10 * 60_000 });
        expect(submitted).toHaveLength(1);
        expect(JSON.stringify(submitted)).toContain(lease.id);
      },
    );

    it("mod が書いた worker.status (source: mod) は読み飛ばし、status の見回りの1件だけになる", async () => {
      const written: Record<string, unknown>[] = [];
      let seq = 0;
      const { caps, submitted } = fakeCaps([
        {
          match: (u, m) => u.includes("/v1/events") && m === "GET",
          respond: () => ({
            items: written.splice(0).map((payload) => ({
              seq: ++seq,
              type: "worker.status",
              task_id: null,
              lease_id: lease.id,
              payload,
            })),
          }),
        },
        {
          match: (u, m) => u.includes("/v1/events") && m === "POST",
          respond: (_u, init) => {
            const body = JSON.parse(init?.body ?? "{}") as {
              type: string;
              payload: Record<string, unknown>;
            };
            if (body.type === "worker.status") written.push(body.payload);
            return {};
          },
        },
        ...emptyRoutes.slice(1),
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
      ]);
      const deps = { getExecStatus: async () => ({ state: "finished" }) };
      const base = Date.parse("2026-12-01T00:00:00.000Z");
      await rawWakeTick(caps, "https://hub.example", deps, new Date(base));
      // 次の見回りで自分の書いたイベントを読んでも、控えは増えない
      await rawWakeTick(caps, "https://hub.example", deps, new Date(base + 10_000));
      expect(state.wakeQueue.items.map((e) => e.key)).toEqual([`worker:${lease.id}:finished`]);
      expect(state.wakeQueue.items[0]?.count).toBe(1);
      await flushWake(caps, "https://hub.example", { now: base + 10 * 60_000 });
      expect(submitted).toHaveLength(1);
      // mod 以外が書いた worker.status は読む
      written.push({ state: "needs_input" });
      await rawWakeTick(caps, "https://hub.example", {}, new Date(base + 12 * 60_000));
      expect(state.wakeQueue.items.map((e) => e.key)).toEqual([`worker:${lease.id}:needs_input`]);
    });

    it("起動し直した後の最初の観測で、知らせ済みの状態を二度起こさない", async () => {
      const { caps } = fakeCaps([
        ...emptyRoutes,
        {
          match: (u, m) => u.includes("/v1/leases") && m === "GET",
          respond: () => ({ items: [lease] }),
        },
      ]);
      const deps = { getExecStatus: async () => ({ state: "finished" }) };
      const base = Date.parse("2026-12-01T00:00:00.000Z");
      await rawWakeTick(caps, "https://hub.example", deps, new Date(base));
      expect(state.wakeQueue.items).toHaveLength(1);
      // 起動し直し: 見回りのキャッシュは消え、控えの鍵は (ファイルから) 残る
      const seen = state.wakeQueue.seen;
      state.execStatusCache = {};
      state.leaseMotion = {};
      state.wakeQueue = { ...emptyWakeQueue(), seen };
      await rawWakeTick(caps, "https://hub.example", deps, new Date(base + 60 * 60_000));
      expect(state.wakeQueue.items).toEqual([]);
    });
  });

  it("CN-08: 未読の伝言が無ければ起こさない", async () => {
    const empty = fakeCaps([
      emptyRoutes[0] as Route,
      {
        match: (u, m) => u.includes("/v1/console/messages") && m === "GET",
        respond: () => ({ items: [] }),
      },
      ...emptyRoutes.slice(1),
    ]);
    const result = await wakeTick(empty.caps, "https://hub.example", {}, new Date());
    expect(result.woke).toBe(false);
    expect(empty.submitted).toHaveLength(0);
  });
});

describe("送り出しの前の確かめ直し", () => {
  const base = Date.parse("2026-12-04T01:00:00.000Z");

  /** Hub と Mac の様子: 中断のままのタスク・開いた lease・生きている pid だけを返す */
  function world(alive: {
    interrupted: string[];
    leases: string[];
    pids: string[];
    agenda?: string[];
    held?: string[];
  }) {
    const ran: string[] = [];
    const { caps, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/tasks") && u.includes("interrupted") && m === "GET",
        respond: () => ({
          items: [
            ...alive.interrupted.map((id) => ({ id, title: id })),
            ...(alive.held ?? []).map((id) => ({ id, title: id, data: { waiting_on: "hold" } })),
          ],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/leases") && u.includes("active") && m === "GET",
        respond: () => ({ items: alive.leases.map((id) => ({ id })) }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && u.includes("open") && m === "GET",
        respond: () => ({ items: (alive.agenda ?? []).map((id) => ({ id })) }),
      },
    ]);
    const withPs = {
      ...caps,
      processRun: async (argv: string[]) => {
        const line = argv.join(" ");
        ran.push(line);
        if (line.includes("ps -o pid=")) {
          return {
            exitCode: alive.pids.length > 0 ? 0 : 1,
            stdout: alive.pids.map((p) => `  ${p}\n`).join(""),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as Caps;
    return { caps: withPs, submitted, ran };
  }

  /** 12/4 の起こし #263 に出た3つと同じ形の項目を控えに入れる */
  function enqueueStale(at: number): void {
    enqueue(
      {
        kind: "task",
        ref: "tsk_206f924ebdbe4cd1",
        action: "interrupted",
        category: "attention",
        text: "タスクが中断のまま：tsk_206f924ebdbe4cd1",
        recheck: { check: "task-status", refs: ["tsk_206f924ebdbe4cd1"], state: "interrupted" },
      },
      at,
    );
    enqueue(
      {
        kind: "unity",
        ref: "mac-a:92745",
        action: "memory",
        category: "info",
        text: "mac-a の Unity (pid 92745) が 10.0GB まで膨らんでいます",
        recheck: { check: "process", refs: ["mac-a:92745"] },
      },
      at,
    );
    enqueue(
      {
        kind: "mod",
        ref: "lse_0caaa938a89e49ae",
        action: "nudge",
        category: "info",
        text: "lse_0caaa938a89e49ae（muse）が10分動かないため、mod が急かしました",
        recheck: { check: "lease-open", refs: ["lse_0caaa938a89e49ae"] },
      },
      at,
    );
    enqueue(
      {
        kind: "agenda",
        ref: "agd_closed",
        action: "due",
        category: "attention",
        text: "agenda の期限が来ました: 済ませた確かめ agd_closed",
        recheck: { check: "agenda-open", refs: ["agd_closed"] },
      },
      at,
    );
  }

  /** まだ成り立つ要対応 (起こす契機にもなる) */
  function enqueueLive(at: number): void {
    enqueue(
      {
        kind: "task",
        ref: "tsk_still",
        action: "interrupted",
        category: "attention",
        text: "タスクが中断のまま：tsk_still",
        recheck: { check: "task-status", refs: ["tsk_still"], state: "interrupted" },
      },
      at,
    );
  }

  it("中断のままでも、控えた後に人間が止めたタスクの項目は出さない", async () => {
    const w = world({ interrupted: [], held: ["tsk_still"], leases: [], pids: [] });
    enqueueLive(base);
    const r = await flushWake(w.caps, "https://hub.example", { now: base + ATTENTION_GATHER_MS });
    expect(r.sent).toBe(false);
    expect(w.submitted).toEqual([]);
  });

  it("状態が戻ったタスク・閉じたプロセス・閉じた lease の項目は出さず、まだ成り立つ項目は届く", async () => {
    const w = world({ interrupted: ["tsk_still"], leases: ["lse_other"], pids: [] });
    enqueueStale(base);
    enqueueLive(base);
    const r = await flushWake(w.caps, "https://hub.example", { now: base + ATTENTION_GATHER_MS });
    expect(r.sent).toBe(true);
    expect(w.submitted[0]).toContain("タスクが中断のまま：tsk_still");
    expect(w.submitted[0]).not.toContain("tsk_206f924ebdbe4cd1");
    expect(w.submitted[0]).not.toContain("pid 92745");
    expect(w.submitted[0]).not.toContain("lse_0caaa938a89e49ae");
    expect(w.submitted[0]).not.toContain("agd_closed");
    // プロセスは Mac ごとに1回の ps で見る
    expect(w.ran.filter((l) => l.includes("ps -o pid=")).length).toBe(1);
  });

  it("まだ成り立つなら、タスク・プロセス・lease の項目は今までどおり届く", async () => {
    const w = world({
      interrupted: ["tsk_206f924ebdbe4cd1"],
      leases: ["lse_0caaa938a89e49ae"],
      pids: ["92745"],
      agenda: ["agd_closed"],
    });
    enqueueStale(base);
    const r = await flushWake(w.caps, "https://hub.example", { now: base + ATTENTION_GATHER_MS });
    expect(r.sent).toBe(true);
    expect(w.submitted[0]).toContain("タスクが中断のまま：tsk_206f924ebdbe4cd1");
    expect(w.submitted[0]).toContain("pid 92745");
    expect(w.submitted[0]).toContain("mod が急かしました");
    expect(w.submitted[0]).toContain("agd_closed");
  });

  it("確かめが読めなければ (Hub が items を返さない) 落とさずに届ける", async () => {
    const { caps, submitted } = fakeCaps([...emptyRoutes]);
    enqueueLive(base);
    const r = await flushWake(caps, "https://hub.example", { now: base + ATTENTION_GATHER_MS });
    expect(r.sent).toBe(true);
    expect(submitted[0]).toContain("タスクが中断のまま：tsk_still");
  });

  it("見回りが入れた中断のタスクは、送り出しまでに in_progress へ戻れば出さない", async () => {
    let interrupted = true;
    const { caps, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/tasks") && u.includes("interrupted") && m === "GET",
        respond: () => ({
          items: interrupted ? [{ id: "tsk_206f924ebdbe4cd1", title: "戻るタスク" }] : [],
        }),
      },
    ]);
    // 1回目の見回りは集め時間の内なので送らずに控える
    state.wakeQueue.lastWakeAt = base;
    await wakeTick(caps, "https://hub.example", {}, new Date(base));
    expect(state.wakeQueue.items.some((e) => e.ref === "tsk_206f924ebdbe4cd1")).toBe(true);
    interrupted = false;
    const r = await flushWake(caps, "https://hub.example", {
      now: base + 10 * 60_000,
    });
    expect(r).toEqual({ sent: false, reason: "only_info" });
    expect(submitted).toHaveLength(0);
    expect(state.wakeQueue.items.some((e) => e.ref === "tsk_206f924ebdbe4cd1")).toBe(false);
  });
});

describe("resumeLines の conductor-memory の節", () => {
  it("記憶の索引・未処理の依頼・直近の成果物が渡る", async () => {
    const { caps, submitted } = fakeCaps([
      { match: (u, m) => u.includes("/v1/leases") && m === "GET", respond: () => ({ items: [] }) },
      {
        match: (u) => u.includes("/v1/summary"),
        respond: () => ({
          tasks_by_status: {},
          active_leases: [],
          prs_needing_attention: [],
          agenda: { open_questions: 0, due: [] },
          pools: [],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/memories") && m === "GET",
        respond: () => ({
          items: [
            { id: "mem_0123456789abcdef", kind: "lesson", scope: "global", content: "教訓テスト" },
          ],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "agd_0123456789abcdef",
              kind: "followup",
              content: "依頼テスト",
              ref: "utt_0123456789abcdef",
            },
            // 同じ発言の followup が重なっていても1件として出す
            {
              id: "agd_0123456789abcde0",
              kind: "followup",
              content: "依頼テスト",
              ref: "utt_0123456789abcdef",
            },
            // 期日が先の followup は、期日が来るまで出さない
            {
              id: "agd_0123456789abcde1",
              kind: "followup",
              content: "夜に頼むこと",
              ref: null,
              due_at: "2999-01-01T00:00:00.000Z",
            },
          ],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/artifacts") && m === "GET",
        respond: () => ({ items: [{ kind: "doc", ref: "docs/design/x.md" }] }),
      },
    ]);
    const { resumeLines } = await import("../src/wake.js");
    const { lines } = await resumeLines(caps, "https://hub.example", "見出し");
    const text = lines.join("\n");
    expect(text).toContain("記憶の索引");
    expect(text).toContain("mem_0123456789abcdef");
    expect(text).toContain("未処理の依頼 (1件)");
    expect(text).toContain("依頼テスト（agenda agd_0123456789abcdef）");
    expect(text).not.toContain("夜に頼むこと");
    expect(text).toContain("直近の成果物");
    expect(text).toContain("docs/design/x.md");
    void submitted;
  });

  it("確認事項は新しい期限で再通知し、配信前に延期・解除された通知は破棄する", async () => {
    let due = "2026-01-01T01:00:00.000Z";
    let active: string | null = due;
    const { caps, submitted } = fakeCaps([
      {
        match: (u) => u.includes("/v1/summary"),
        respond: () => ({
          agenda: {
            due: [{ id: "agd_test", content: "再通知テスト", kind: "waiting_on", due_at: due }],
            open_questions: 0,
          },
          active_leases: [],
          pools: [],
          tasks_by_status: {},
          prs_needing_attention: [],
        }),
      },
      {
        match: (u) => u.includes("/v1/agenda"),
        respond: () => ({
          items: [{ id: "agd_test", kind: "waiting_on", status: "open", due_at: active }],
        }),
      },
    ]);
    let t = Date.now();
    const tick = async () => {
      t += 10 * 60_000;
      await wakeTick(caps, "https://hub.example", {}, new Date(t));
      return submitted.filter((t) => t.includes("再通知テスト")).length;
    };
    expect(await tick()).toBe(1);
    expect(await tick()).toBe(1);
    due = "2026-01-01T02:00:00.000Z";
    active = null;
    expect(await tick()).toBe(1);
    due = "2026-01-01T03:00:00.000Z";
    active = "2027-01-01T00:00:00.000Z";
    expect(await tick()).toBe(1);
    due = "2026-01-01T04:00:00.000Z";
    active = due;
    expect(await tick()).toBe(2);
  });
  it("stale_refs のある agenda は期限・未処理・起動し直しの行に古い可能性の1行が付く", async () => {
    const stale = [
      { id: "lse_1111111111111111", state: "released" },
      { id: "tsk_3333333333333333", state: "done" },
    ];
    const note =
      "古い可能性：lse_1111111111111111 は閉じた・tsk_3333333333333333 は done。見直して消すか書き直す";
    const agendaItems = [
      {
        id: "agd_due",
        due_at: "2026-01-01T00:00:00.000Z",
        kind: "waiting_on",
        content: "期限の来た控え",
        ref: null,
        status: "open",
        stale_refs: stale,
      },
      {
        id: "agd_follow",
        kind: "followup",
        content: "未処理の控え",
        ref: null,
        status: "open",
        stale_refs: [{ id: "tsk_4444444444444444", state: "cancelled" }],
      },
    ];
    const routes: Route[] = [
      { match: (u, m) => u.includes("/v1/events") && m === "GET", respond: () => ({ items: [] }) },
      {
        match: (u) => u.includes("/v1/summary"),
        respond: () => ({
          tasks_by_status: {},
          active_leases: [],
          prs_needing_attention: [],
          agenda: {
            open_questions: 0,
            due: [
              {
                id: "agd_due",
                kind: "waiting_on",
                content: "期限の来た控え",
                due_at: "2026-01-01T00:00:00.000Z",
                stale_refs: stale,
              },
            ],
          },
          pools: [],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && m === "GET",
        respond: () => ({ items: agendaItems }),
      },
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({ items: [] }),
      },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
      { match: (u, m) => u.includes("/v1/leases") && m === "GET", respond: () => ({ items: [] }) },
      {
        match: (u, m) => u.includes("/v1/memories") && m === "GET",
        respond: () => ({ items: [] }),
      },
      {
        match: (u, m) => u.includes("/v1/artifacts") && m === "GET",
        respond: () => ({ items: [] }),
      },
    ];
    const { caps, submitted } = fakeCaps(routes);
    const { resumeLines } = await import("../src/wake.js");
    const { lines } = await resumeLines(caps, "https://hub.example", "見出し");
    expect(lines.join("\n")).toContain(`  - agenda: 期限の来た控え\n    ${note}`);
    expect(lines.join("\n")).toContain(
      "古い可能性：tsk_4444444444444444 は cancelled。見直して消すか書き直す",
    );
    await wakeTick(caps, "https://hub.example", {}, new Date());
    const woke = submitted.join("\n");
    expect(woke).toContain(`agenda の期限が来ました: 期限の来た控え\n${note}`);
    expect(woke).toContain("未処理の依頼：未処理の控え（agenda agd_follow）");
    expect(woke).toContain("古い可能性：tsk_4444444444444444 は cancelled。見直して消すか書き直す");
  });

  it("見回りが instruction の発言の取りこぼしを照合し followup を作る", async () => {
    const { caps, posted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "utt_0123456789abcdef",
              text: "取りこぼした依頼の本文です",
              created_at: new Date().toISOString(),
            },
          ],
        }),
      },
      { match: (u, m) => u.includes("/v1/agenda") && m === "GET", respond: () => ({ items: [] }) },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
    ]);
    await wakeTick(caps, "https://hub.example", {}, new Date());
    const agendaPost = posted.find((p) => p.url.includes("/v1/agenda"));
    expect(agendaPost).toBeDefined();
    expect(agendaPost?.body.kind).toBe("followup");
    expect(agendaPost?.body.ref).toBe("utt_0123456789abcdef");
    // followup の本文には発言の本文が入る
    expect(agendaPost?.body.content).toContain("取りこぼした依頼の本文です");
  });

  it("見回りは照合の窓の発言と、open か発言を ref に持つ agenda だけを引き、done の agenda でも照合済みとみなす", async () => {
    const now = new Date();
    const gets: string[] = [];
    const { caps, posted } = fakeCaps([
      {
        match: (u, m) => {
          if (m === "GET") gets.push(u);
          return false;
        },
        respond: () => ({}),
      },
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({
          items: [
            { id: "utt_0123456789abcdef", text: "済んだ依頼", created_at: now.toISOString() },
          ],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && u.includes("refs=") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "agd_0123456789abcdef",
              kind: "followup",
              status: "done",
              ref: "utt_0123456789abcdef",
              content: "済んだ依頼",
            },
          ],
        }),
      },
      { match: (u, m) => u.includes("/v1/agenda") && m === "GET", respond: () => ({ items: [] }) },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
    ]);
    await wakeTick(caps, "https://hub.example", {}, now);
    const utterancesGet = gets.find((u) => u.includes("/v1/utterances"));
    expect(utterancesGet).toContain("since=");
    expect(
      gets.some((u) => u.includes("/v1/agenda") && u.includes("refs=utt_0123456789abcdef")),
    ).toBe(true);
    expect(
      gets.some(
        (u) => /\/v1\/agenda(\?|$)/.test(u) && !u.includes("status=") && !u.includes("refs="),
      ),
    ).toBe(false);
    expect(posted.find((p) => p.url.includes("/v1/agenda"))).toBeUndefined();
  });

  it("見回りは古い instruction の発言を照合しない", async () => {
    const { caps, posted, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "utt_0123456789abcdef",
              text: "昔の依頼の本文です",
              created_at: "2026-11-28T10:00:00+09:00",
            },
          ],
        }),
      },
      { match: (u, m) => u.includes("/v1/agenda") && m === "GET", respond: () => ({ items: [] }) },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
    ]);
    await wakeTick(caps, "https://hub.example", {}, new Date());
    expect(posted.find((p) => p.url.includes("/v1/agenda"))).toBeUndefined();
    expect(submitted.join("\n")).not.toContain("未処理の依頼");
  });

  it("起こしでは未処理の依頼が1件1行で本文の先頭と agenda の ID を持ち、二重に出ない", async () => {
    const longText = `起こしテストの依頼です。${"詳".repeat(100)}`;
    const { caps, posted, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "utt_0123456789abcdef",
              text: longText,
              created_at: new Date().toISOString(),
            },
          ],
        }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "agd_0123456789abcdef",
              kind: "followup",
              status: "open",
              ref: "utt_0123456789abcdef",
              content: "要約だけの本文",
            },
          ],
        }),
      },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
    ]);
    await wakeTick(caps, "https://hub.example", {}, new Date());
    // agenda が既にあるので followup は作り直さない
    expect(posted.find((p) => p.url.includes("/v1/agenda"))).toBeUndefined();
    const wakeText = submitted.join("\n");
    const requestLines = wakeText.split("\n").filter((l) => l.includes("未処理の依頼"));
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]).toContain(longText.slice(0, 80));
    expect(requestLines[0]).toContain("agd_0123456789abcdef");
    expect(requestLines[0]).not.toContain("要約だけの本文");
  });

  it("整理役への指示と dreaming の followup は Conductor の起こしに出さない (整理役が受け持つ)", async () => {
    const { caps, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/utterances") && m === "GET",
        respond: () => ({ items: [] }),
      },
      {
        match: (u, m) => u.includes("/v1/agenda") && m === "GET",
        respond: () => ({
          items: [
            {
              id: "agd_00000000000000a1",
              kind: "followup",
              status: "open",
              ref: "mrv_0123456789abcdef",
              content: "整理役への指示（記憶への指示: x）: 〇〇の記憶とまとめて",
            },
            {
              id: "agd_00000000000000a2",
              kind: "followup",
              status: "open",
              ref: "dreaming:2026-12-04",
              content: "dreaming: 矛盾・昇格などの提案が3件あります",
            },
            {
              id: "agd_00000000000000a3",
              kind: "followup",
              status: "open",
              ref: "promotion:2026-12-04",
              content: "dreaming: CLAUDE.md への昇格の候補が1件あります",
            },
          ],
        }),
      },
      { match: (u, m) => u.includes("/v1/tasks") && m === "GET", respond: () => ({ items: [] }) },
    ]);
    await wakeTick(caps, "https://hub.example", {}, new Date());
    const text = submitted.join("\n");
    expect(text).not.toContain("整理役への指示");
    expect(text).not.toContain("agd_00000000000000a1");
    expect(text).not.toContain("agd_00000000000000a2");
    // 昇格の候補は CLAUDE.md へのコミットなので Conductor に残る
    expect(text).toContain("agd_00000000000000a3");
  });
});

describe("起動し直しの記憶の索引", () => {
  const mem = (i: number, content: string) => ({
    id: `mem_${String(i).padStart(16, "0")}`,
    kind: "lesson",
    scope: "global",
    content,
  });

  it("1件の本文を切り、全体を上限の文字数に収め、落とした件数を書く", () => {
    const items = Array.from({ length: 40 }, (_, i) => mem(i, "あ".repeat(300)));
    const lines = memoryIndexLines(items);
    const body = lines.slice(0, -1);
    expect(body.every((l) => l.endsWith("…"))).toBe(true);
    expect(body.every((l) => l.length < MEMORY_INDEX_LINE_CHARS + 60)).toBe(true);
    expect(body.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(MEMORY_INDEX_MAX_CHARS);
    expect(lines.at(-1)).toBe(`  - (ほか ${40 - body.length} 件は索引の上限で省略)`);
  });

  it("短い本文は切らず、全部入れば省略の行を出さない", () => {
    const lines = memoryIndexLines([mem(1, "短い教訓")]);
    expect(lines).toEqual(["  - [lesson] mem_0000000000000001 (global) 短い教訓"]);
  });
});

describe("CI の足場の落ち (ランナー・エージェント)", () => {
  const hub = "https://hub.example";
  const now = Date.parse("2026-12-04T02:00:00Z");
  const old = "2026-12-04T01:30:00Z";
  const pr = {
    ref: "o/g#7",
    project_id: "g",
    updated_at: old,
    data: { ci: "pending", head_sha: "abc" },
  };

  function setup(opts: {
    checkRuns?: unknown[];
    runners?: unknown[];
    agents?: unknown[];
    ssh?: (argv: string[]) => number;
  }) {
    const routes: Route[] = [
      ...emptyRoutes,
      { match: (u) => u.includes("/v1/prs"), respond: () => ({ items: [pr] }) },
      { match: (u) => u.includes("/v1/leases"), respond: () => ({ items: [] }) },
      { match: (u) => u.includes("/v1/projects"), respond: () => ({ items: [] }) },
      {
        match: (u) => u.includes("/v1/agents"),
        respond: () => ({ items: opts.agents ?? [] }),
      },
    ];
    const fake = fakeCaps(routes);
    (fake.caps as unknown as { processRun: unknown }).processRun = async (argv: string[]) => {
      const cmd = argv.join(" ");
      if (cmd.includes("/check-runs"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({ check_runs: opts.checkRuns ?? [] }),
          stderr: "",
        };
      if (cmd.includes("orgs/sample-team-org/actions/runners"))
        return { exitCode: 0, stdout: JSON.stringify({ runners: opts.runners ?? [] }), stderr: "" };
      if (cmd.startsWith("gh api")) return { exitCode: 1, stdout: "", stderr: "404" };
      if (argv[0] === "ssh") return { exitCode: opts.ssh?.(argv) ?? 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    return fake;
  }

  it("CI が走り出さず15分を過ぎたら、待っている PR を添えて起こす。走り出していれば起こさない", async () => {
    const queued = setup({
      checkRuns: [{ name: "build", status: "queued", started_at: old }],
    });
    await wakeTick(queued.caps, hub, {}, new Date(now));
    expect(queued.submitted.join("\n")).toContain("o/g#7 の CI が順番待ちのまま走り出しません");

    resetState();
    const running = setup({
      checkRuns: [
        { name: "build", status: "in_progress", started_at: old },
        { name: "test", status: "queued", started_at: old },
      ],
    });
    await wakeTick(running.caps, hub, {}, new Date(now));
    expect(running.submitted.join("\n")).not.toContain("順番待ち");
  });

  it("self-hosted ランナーが offline なら、待っている PR を添えて起こす。online なら起こさない", async () => {
    const down = setup({
      checkRuns: [{ name: "build", status: "queued", started_at: old }],
      runners: [{ name: "win-a", status: "offline" }],
    });
    await wakeTick(down.caps, hub, {}, new Date(now));
    const text = down.submitted.join("\n");
    expect(text).toContain("self-hosted ランナーが offline：sample-team-org/win-a");
    expect(text).toContain("待っている PR：o/g#7");

    resetState();
    const up = setup({ runners: [{ name: "win-a", status: "online" }] });
    await wakeTick(up.caps, hub, {}, new Date(now));
    expect(up.submitted.join("\n")).not.toContain("ランナーが offline");
  });
});

describe("GitHub Actions の実行 (workflow run) の順番待ち", () => {
  const hub = "https://hub.example";
  const now = Date.parse("2026-12-04T06:00:00Z");
  const iso = (minAgo: number): string => new Date(now - minAgo * 60_000).toISOString();

  function setup(runs: Record<string, unknown[]>, openPrs: unknown[] = []) {
    const fake = fakeCaps([
      ...emptyRoutes,
      {
        match: (u) => u.includes("/v1/prs"),
        // Hub と同じく state は一致で、needs_attention は ci_failing・changes_requested・approved で絞る
        respond: (u) => {
          const q = new URL(u).searchParams;
          const items = (openPrs as { state?: string }[]).filter((p) => {
            const s = p.state ?? "open";
            if (q.get("state") && s !== q.get("state")) return false;
            if (q.get("needs_attention") === "1")
              return ["ci_failing", "changes_requested", "approved"].includes(s);
            return true;
          });
          return { items };
        },
      },
      { match: (u) => u.includes("/v1/leases"), respond: () => ({ items: [] }) },
      {
        match: (u) => u.includes("/v1/projects"),
        respond: () => ({
          items: [
            { repo: "o/game", status: "active" },
            { repo: "o/old", status: "archived" },
          ],
        }),
      },
    ]);
    const asked: string[] = [];
    (fake.caps as unknown as { processRun: unknown }).processRun = async (argv: string[]) => {
      const cmd = argv.join(" ");
      asked.push(cmd);
      const m = cmd.match(/repos\/o\/game\/actions\/runs\?status=(\w+)/);
      if (m)
        return {
          exitCode: 0,
          stdout: JSON.stringify({ workflow_runs: runs[m[1] ?? ""] ?? [] }),
          stderr: "",
        };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    return { ...fake, asked };
  }
  const run = (id: number, minAgo: number, extra: Record<string, unknown> = {}) => ({
    id,
    name: "Test",
    head_branch: "main",
    event: "push",
    created_at: iso(minAgo),
    ...extra,
  });

  it("main の push の queued を、リポジトリ・ブランチ・ワークフロー名・run id・待ち始め付きで拾う", async () => {
    const f = setup({ queued: [run(111, 240)] });
    await wakeTick(f.caps, hub, {}, new Date(now));
    const text = f.submitted.join("\n");
    expect(text).toContain("o/game main Test run 111");
    expect(text).toContain("待ち始め");
    expect(f.asked.some((c) => c.includes("o/old"))).toBe(false);
  });

  it("check run の無い pending も拾う", async () => {
    const f = setup({ pending: [run(222, 120)] });
    await wakeTick(f.caps, hub, {}, new Date(now));
    expect(f.submitted.join("\n")).toContain("run 222（pending");
  });

  it("15分未満は拾わない", async () => {
    const f = setup({ queued: [run(333, 14)] });
    await wakeTick(f.caps, hub, {}, new Date(now));
    expect(f.submitted.join("\n")).not.toContain("実行が15分以上");
  });

  it("同じブランチの古い待ちと、open でない PR のブランチの待ちを取り消しの候補に分ける", async () => {
    const f = setup(
      {
        queued: [
          run(1, 240),
          run(2, 120),
          run(3, 60, {
            head_branch: "work/tsk_x",
            event: "pull_request",
            pull_requests: [{ number: 9 }],
          }),
          run(4, 50, {
            head_branch: "work/tsk_y",
            event: "pull_request",
            pull_requests: [{ number: 10 }],
          }),
          run(5, 40, {
            head_branch: "work/tsk_z",
            event: "pull_request",
            pull_requests: [{ number: 11 }],
          }),
        ],
      },
      [
        { ref: "o/game#10", project_id: "g", state: "open", updated_at: iso(1) },
        { ref: "o/game#11", project_id: "g", state: "ci_failing", updated_at: iso(1) },
      ],
    );
    await wakeTick(f.caps, hub, {}, new Date(now));
    const text = f.submitted.join("\n");
    const cand = text.split("取り消しの候補：")[1] ?? "";
    expect(cand).toContain("run 1（");
    expect(cand).toContain("run 3（");
    expect(cand).not.toContain("run 2（");
    expect(cand).not.toContain("run 4（");
    expect(cand).not.toContain("run 5（");
    expect(text.split("取り消しの候補：")[0]).toContain("run 2（");
    expect(text.split("取り消しの候補：")[0]).toContain("run 5（");
    expect(f.asked.every((c) => !/cancel|rerun/.test(c))).toBe(true);
  });

  it("同じ待ちでは重ねて起こさない", async () => {
    const f = setup({ queued: [run(111, 240)] });
    await wakeTick(f.caps, hub, {}, new Date(now));
    const n = f.submitted.length;
    await wakeTick(f.caps, hub, {}, new Date(now + 11 * 60_000));
    expect(f.submitted.slice(n).join("\n")).not.toContain("run 111");
  });
});

describe("休みの lease も含めて、Worker 側が10分動かなければ起こし、1時間おきに起こし直す", () => {
  const base = Date.parse("2026-12-05T00:00:00.000Z");
  const min = 60_000;
  const lease = {
    id: "lse_f68b6d6b899e43ef",
    agent_id: "mac-a-muse",
    project_id: "demo",
    task_id: "tsk_1111111111111111",
    acquired_at: new Date(base).toISOString(),
  };
  const STILL_TEXT = "分動いていません";
  const routesWith = (leases: () => unknown[], waitingOn: string | null = null): Route[] => [
    ...emptyRoutes,
    {
      match: (u, m) => u.includes("/v1/leases") && m === "GET",
      respond: () => ({ items: leases() }),
    },
    {
      match: (u, m) => u.includes("/v1/agents") && m === "GET",
      respond: () => ({ items: [{ id: "mac-a-muse", kind: "muse" }] }),
    },
    {
      match: (u, m) => u.includes(`/v1/tasks/${lease.task_id}`) && m === "GET",
      respond: () => ({
        id: lease.task_id,
        title: "Muse の調べ物",
        data: { waiting_on: waitingOn },
      }),
    },
  ];
  const finished = { getExecStatus: async () => ({ state: "finished" }) };
  const tick = (caps: Caps, deps: object, atMin: number) =>
    wakeTick(caps, "https://hub.example", deps, new Date(base + atMin * min));
  const stillWakes = (submitted: string[]) => submitted.filter((t) => t.includes(STILL_TEXT));

  it("Conductor が処理中の起こしは止まりにせず、ターン完了から10分・処理中でも30分で起こす", () => {
    const since = new Date(base).toISOString();
    state.leaseMotion = { lse_a: { key: "finished", since } };
    noteHandled("lse_a", new Date(base + 1 * min));
    state.conductorWorking = true;
    state.turnStartedAt = new Date(base + 1 * min).toISOString();
    expect(stillAction("lse_a", new Date(base + 11 * min), false)).toBeNull();
    expect(stillAction("lse_a", new Date(base + 31 * min), false)?.kind).toBe("wake");
    state.conductorWorking = false;
    state.turnCompletedAt = new Date(base + 20 * min).toISOString();
    expect(stillAction("lse_a", new Date(base + 29 * min), false)).toBeNull();
    expect(stillAction("lse_a", new Date(base + 30 * min), false)?.kind).toBe("wake");
  });

  it("panel_state unknown でも last_activity_at の変化で止まりを数え直す", () => {
    const status = (lastActivityAt: string) => ({
      state: "working",
      note: "Muse のスレッド: 自分: 指示書",
      last_activity_at: lastActivityAt,
      stop_visible: false,
      busy: null,
      panel_status: "unknown",
      panel_state: "unknown" as const,
      thread_open_items: null,
      panel_active_last: "別のコマンドを実行していますは実行中です。",
    });
    observeMotion("lse_unknown", status(new Date(base).toISOString()), new Date(base));
    expect(stillAction("lse_unknown", new Date(base + 4 * min), true)).toBeNull();
    observeMotion(
      "lse_unknown",
      status(new Date(base + 4 * min).toISOString()),
      new Date(base + 4 * min),
    );
    expect(stillAction("lse_unknown", new Date(base + 8 * min), true)).toBeNull();
    expect(stillAction("lse_unknown", new Date(base + 9 * min), true)?.kind).toBe("nudge");
    expect(watchSignalPayload("lse_unknown", 5)).toMatchObject({
      panel_status: "unknown",
      panel_state: "unknown",
      thread_open_items: null,
      panel_active_last: null,
    });
  });

  it("finished のまま 10 分で1回だけ、lease・エージェント・タスクの題と決めることを書いて要対応で起こす", async () => {
    const { caps, submitted } = fakeCaps(routesWith(() => [lease]));
    await tick(caps, finished, 0);
    // Muse の休みは2回目から status を引かないが、記録した動きで見張る
    await tick(caps, finished, 9);
    expect(stillWakes(submitted)).toHaveLength(0);
    // お知らせ (info) だけでは起こさないので、この回で起きたことが要対応 (attention) の印
    expect((await tick(caps, finished, 11)).woke).toBe(true);
    const wakes = stillWakes(submitted);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`${lease.id}（mac-a-muse）が 11 分動いていません（finished）`);
    expect(wakes[0]).toContain(`タスク：Muse の調べ物（${lease.task_id}）`);
    expect(wakes[0]).toContain("答え・次の指示・閉じのどれが要るかを決める");
  });

  it("動かないままなら、1 時間おきに起こし直す", async () => {
    expect(STILL_REWAKE_MS).toBe(60 * min);
    const { caps, submitted } = fakeCaps(routesWith(() => [lease]));
    await tick(caps, finished, 0);
    await tick(caps, finished, 11);
    await tick(caps, finished, 40);
    await tick(caps, finished, 69);
    expect(stillWakes(submitted)).toHaveLength(1);
    await tick(caps, finished, 71);
    expect(stillWakes(submitted)).toHaveLength(2);
    expect(stillWakes(submitted)[1]).toContain("71 分動いていません");
  });

  it("lease の ID を書いた先の時刻の followup があれば、その時刻まで起こし直さない", async () => {
    const due = new Date(base + 200 * min).toISOString();
    const { caps, submitted } = fakeCaps([
      {
        match: (u, m) => u.includes("/v1/agenda") && m === "GET",
        respond: () => ({
          items: [
            {
              kind: "followup",
              ref: null,
              content: `枠が戻ったら ${lease.id} に再開を送る`,
              due_at: due,
            },
          ],
        }),
      },
      ...routesWith(() => [lease]),
    ]);
    await tick(caps, finished, 0);
    await tick(caps, finished, 11);
    await tick(caps, finished, 71);
    await tick(caps, finished, 131);
    expect(stillWakes(submitted)).toHaveLength(0);
    await tick(caps, finished, 201);
    expect(stillWakes(submitted)).toHaveLength(1);
    expect(stillWakes(submitted)[0]).toContain("201 分動いていません");
  });

  it("閉じた lease には出さない", async () => {
    let open = true;
    const { caps, submitted } = fakeCaps(routesWith(() => (open ? [lease] : [])));
    await tick(caps, finished, 0);
    await tick(caps, finished, 5);
    open = false; // qt_exec_close で返却され、active の一覧から消えた
    await tick(caps, finished, 11);
    await tick(caps, finished, 60);
    expect(stillWakes(submitted)).toHaveLength(0);
  });

  it("送っても Worker が動かなければ、送ったことに関わらず 10 分で起こし、休みの Muse でも送った後は毎回引く", async () => {
    const { caps, submitted } = fakeCaps(routesWith(() => [lease]));
    let polls = 0;
    const waiting = {
      getExecStatus: async () => {
        polls++;
        return { state: "needs_input", note: "Muse のスレッド: 計測を報告しました" };
      },
    };
    await tick(caps, waiting, 0);
    await tick(caps, waiting, 2);
    await tick(caps, waiting, 4);
    const before = polls;
    noteSent(lease.id, new Date(base + 5 * min)); // 送ったが Muse に届かなかった
    await tick(caps, waiting, 6);
    await tick(caps, waiting, 8);
    expect(polls).toBe(before + 2);
    expect(stillWakes(submitted)).toHaveLength(0);
    await tick(caps, waiting, 10);
    const wakes = stillWakes(submitted);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(
      "10 分動いていません（needs_input・送った後も変化なし）：計測を報告しました",
    );
  });

  it("送った後に動けば数え直し、休みに戻ったら引くのをやめる", async () => {
    const { caps, submitted } = fakeCaps(routesWith(() => [lease]));
    await tick(caps, finished, 0);
    await tick(caps, finished, 2);
    noteSent(lease.id, new Date(base + 5 * min)); // qt_exec_send で次を渡した
    let polls = 0;
    const counted = (st: object) => ({
      getExecStatus: async () => {
        polls++;
        return st;
      },
    });
    await tick(caps, counted({ state: "working", note: "Muse のスレッド: 続き" }), 6);
    await tick(caps, counted({ state: "working", note: "Muse のスレッド: 続き2" }), 12);
    await tick(caps, counted({ state: "finished", note: "Muse のスレッド: 済み" }), 20);
    await tick(caps, counted({ state: "finished", note: "Muse のスレッド: 済み" }), 22);
    const after = polls;
    await tick(caps, counted({ state: "finished", note: "Muse のスレッド: 済み" }), 24);
    expect(polls).toBe(after);
    expect(stillWakes(submitted)).toHaveLength(0);
  });

  it("人間の答えを待つタスクの lease では起こさない", async () => {
    const { caps, submitted } = fakeCaps(routesWith(() => [lease], "human"));
    await tick(caps, finished, 0);
    await tick(caps, finished, 11);
    await tick(caps, finished, 80);
    expect(stillWakes(submitted)).toHaveLength(0);
  });
});

describe("起こしの Worker の節の1行", () => {
  it("failed には落ちた理由 (エージェントに届かない) を添える", () => {
    expect(
      workerStateDetail({
        state: "failed",
        reason:
          "エージェント win-a に届かず Worker が消えました。マシン・WSL の起動を確かめ、作業フォルダの変更を引き継いで付け直してください。Worker には催促していません",
      }),
    ).toBe(
      "：エージェント win-a に届かず Worker が消えました。マシン・WSL の起動を確かめ、作業フォルダの変更を引き継いで付け直してください。Worker には催促していません",
    );
    expect(workerStateDetail({ state: "needs_input", questions: ["a", "b"] })).toBe("：a / b");
    expect(workerStateDetail({ state: "working" })).toBe("");
  });
  it("上限で止まったエージェントに渡し先の決まりがあれば、待たずに渡すよう添える", () => {
    expect(workerStateDetail({ state: "usage_limited" }, "antigravity")).toBe("");
    state.operations = {
      repository: "sample-team/quartetto",
      limit_handoffs: { antigravity: "muse" },
    };
    expect(workerStateDetail({ state: "usage_limited" }, "antigravity")).toBe(
      "：qt_exec_cancel で閉じ、進み具合を書き添えて同じホストの muse に引き継いでください",
    );
    expect(workerStateDetail({ state: "usage_limited" }, "claude-local")).toBe("");
    expect(workerStateDetail({ state: "usage_limited" })).toBe("");
  });
});

describe("restartedSince", () => {
  it("finished は最後に動いた時刻から数える (lease の取得から何時間も経っていても)", () => {
    const status = { state: "finished", last_activity_at: "2026-12-06T00:08:00.000Z" };
    expect(restartedSince(status)).toBe("2026-12-06T00:08:00.000Z");
  });
  it("いつからその状態か分からなければ時刻を置かない", () => {
    expect(restartedSince({ state: "finished" })).toBeUndefined();
    expect(
      restartedSince({ state: "working", last_activity_at: "2026-12-06T00:59:00.000Z" }),
    ).toBeUndefined();
  });
});

describe("デプロイ待ちの起こし", () => {
  it("デプロイ待ちのタスクを題と面で要対応に出し、同じ顔ぶれでは出し直さない", async () => {
    const { caps, submitted } = fakeCaps([
      ...emptyRoutes,
      {
        match: (u, m) => u.includes("/v1/deploys") && m === "GET",
        respond: () => ({
          deployed: {},
          waiting: [
            {
              task_id: "tsk_0123456789abcdef",
              title: "優先の順を戻す",
              surfaces: ["console"],
              commits: [{ sha: "a".repeat(40), surfaces: ["console"] }],
            },
          ],
        }),
      },
    ]);
    const withRoot = { ...caps, sessionRoot: () => "/repo" } as unknown as Caps;
    const base = Date.parse("2026-12-12T12:00:00.000Z");
    const first = await wakeTick(withRoot, "https://hub.example", {}, new Date(base));
    expect(first.woke).toBe(true);
    expect(submitted[0]).toContain("デプロイ待ちのタスクが 1 件：「優先の順を戻す」(Console)");
    const again = await wakeTick(withRoot, "https://hub.example", {}, new Date(base + 10 * 60_000));
    expect(again.woke).toBe(false);
  });
});
