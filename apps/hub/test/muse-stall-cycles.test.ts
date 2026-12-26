import { beforeAll, expect, it, vi } from "vitest";
import { createRunner } from "../../runner/runner/runner.js";
import type { Caps, HubFetch } from "../../runner/src/caps.js";
import { sha256Hex } from "../src/auth.js";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, input, runner } from "./runner-fixture.js";

// 起動記録と送信控えは端末のファイルなので、観測と報告の経路だけを実物で通す
vi.mock("../../runner/runner/ownership.js", () => ({
  checkpoint: async () => {},
  inspect: async (id: { lease_id: string; request_id: string }) => ({
    source: "thread",
    ref: {
      task_url: `https://muse.ai/thread/${id.request_id}`,
      muse_control_host: "mac-a",
    },
  }),
}));
vi.mock("../../runner/runner/outbox.js", () => ({
  openOutbox: () => ({
    close() {},
    has: () => false,
    pending: () => null,
    reconcile() {},
    save() {},
    acknowledge() {},
  }),
}));

const note = "Muse の返事待ち (最後の発言は Runner)";

beforeAll(async () => {
  await env.DB.prepare("UPDATE projects SET repo=NULL WHERE id='quartetto'").run();
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    {
      id: "stall-cycles",
      token_sha256: await sha256Hex("a".repeat(43)),
      projects: ["quartetto"],
      expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
    },
  ]);
  env.MCP_EVENTS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  env.MCP_WEBHOOK_ORIGINS = JSON.stringify(["https://callbacks.example.com"]);
  env.MCP_STALLED_EVENTS_ENABLED = "1";
  await env.DB.prepare(
    `INSERT INTO mcp_event_subscriptions
      (id,principal_id,project_id,event_name,target,secret_ciphertext,secret_digest,verified_at,expires_at)
     VALUES ('sub_stall_cycles','stall-cycles','quartetto','task.stalled',
      'https://callbacks.example.com/stall','x','y',?,?)`,
  )
    .bind(Date.now(), Date.now() + 24 * 3600_000)
    .run();
});

interface Scenario {
  name: string;
  /** 観測する時刻 (秒)。先頭が0で、最後まで回す */
  polls: number[];
  /** task.stalled が出る時刻 (秒)。出なければ null */
  stalledAt: number | null;
  /** Hub へ実際に送られた観測報告の件数 */
  reports: number;
  /** 古い Hub のように継続の項目を断る */
  rejectContinuity?: boolean;
}

const every = (step: number, until: number) =>
  Array.from({ length: until / step + 1 }, (_, i) => i * step);

const scenarios: Scenario[] = [
  { name: "周期15秒", polls: every(15, 675), stalledAt: 600, reports: 12 },
  { name: "周期20秒", polls: every(20, 660), stalledAt: 600, reports: 12 },
  { name: "周期40秒", polls: every(40, 680), stalledAt: 640, reports: 9 },
  { name: "周期55秒", polls: every(55, 770), stalledAt: null, reports: 8 },
  {
    name: "間引き中に一度途切れる",
    polls: [
      0,
      15,
      30,
      45,
      105,
      ...every(15, 600)
        .map((s) => s + 105)
        .slice(1),
    ],
    stalledAt: 705,
    reports: 12,
  },
  {
    name: "古い Hub が継続の項目を断る",
    polls: every(15, 300),
    stalledAt: null,
    reports: 7,
    rejectContinuity: true,
  },
];

it.each(scenarios)("$name の観測報告で停滞を数える", async (scenario) => {
  const request_id = `stall-${scenario.name.replaceAll(/[^a-z0-9]+/gi, "-")}-${scenario.polls.length}`;
  const start = await startOnMcp(
    env,
    { ...input, request_id, kind: "muse", goal: "停滞の周期を検証" },
    { create: true },
  );
  const found = (await call(`${runner}${start.key}/claim?kinds=muse&assigned=all`, {}, "relay"))
    .body.start;
  expect(found?.lease_id).toBeTruthy();
  const leaseId = found.lease_id as string;
  const zero = Date.now() + 1000;
  const activity = { activity_text: note, last_activity_at: new Date(zero).toISOString() };
  const setup = await call(
    `${runner}${start.key}/report`,
    {
      status: "running",
      lease_id: leaseId,
      version: found.version,
      external_ref: {
        task_url: `https://muse.ai/thread/${start.key}`,
        muse_control_host: "mac-a",
        muse_observation: "responding",
      },
      activity,
    },
    "relay",
  );
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);

  let reports = 0;
  let rejected = 0;
  const fetch: HubFetch = async (url, init) => {
    const target = new URL(url);
    const path = target.pathname.replace(/^\/v1\//, "") + target.search;
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (target.pathname.endsWith("/report") && body?.lease_id === leaseId) {
      reports++;
      if (scenario.rejectContinuity && "progress_observations_continuous" in body) {
        rejected++;
        return {
          status: 400,
          ok: false,
          text: JSON.stringify({
            error: {
              code: "validation_failed",
              message: 'Unrecognized key: "progress_observations_continuous"',
            },
          }),
        };
      }
    }
    const res = await call(path, body, "relay", init.method);
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      text: JSON.stringify(res.body),
    };
  };
  const poll = createRunner(
    {
      fetch,
      selfHost: async () => ({ host: "mac-a" }),
      processRun: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      }),
      museControl: {
        host: "mac-a",
        run: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            state: "needs_input",
            busy: false,
            stop_visible: false,
            thread_open_items: 0,
            panel_status: "リンク済み",
            last_messages: ["検証"],
          }),
          stderr: "",
          isStdoutTruncated: false,
          isStderrTruncated: false,
        }),
      },
      fsRead: async () => "",
      fsExists: async () => false,
    } as unknown as Caps,
    "https://hub.example.com",
    "mac-a",
  );
  const stalled = () =>
    env.DB.prepare(
      "SELECT count(*) AS n FROM mcp_task_events WHERE event_name='task.stalled' AND lease_id=?",
    )
      .bind(leaseId)
      .first<number>("n");
  const sample = () =>
    env.DB.prepare("SELECT first_seen,last_seen FROM mcp_task_progress_samples WHERE lease_id=?")
      .bind(leaseId)
      .first<{ first_seen: number; last_seen: number }>();

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const sec of scenario.polls) {
      vi.setSystemTime(zero + sec * 1000);
      await poll();
      const expected = scenario.stalledAt !== null && sec >= scenario.stalledAt ? 1 : 0;
      expect(await stalled(), `${scenario.name} ${sec}秒`).toBe(expected);
    }
  } finally {
    vi.useRealTimers();
  }
  expect(reports).toBe(scenario.reports);
  if (scenario.rejectContinuity) {
    // 断られたのは最初の1回だけで、以後は項目なしで送り直して通る
    expect(rejected).toBe(1);
    expect((await sample())?.first_seen).toBeGreaterThan(zero);
  }
  // 次の場面の poll で前の lease を観測し続けない
  await env.DB.prepare("UPDATE worker_starts SET status='failed' WHERE lease_id=?")
    .bind(leaseId)
    .run();
  if (scenario.name === "周期55秒") {
    // 観測が45秒より空く周期では、変更前と同じく数え直し続ける
    expect(await sample()).toEqual({ first_seen: zero + 770_000, last_seen: zero + 770_000 });
  }
});
