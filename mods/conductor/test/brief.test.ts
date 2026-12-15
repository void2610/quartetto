import { beforeEach, describe, expect, it } from "vitest";
import { briefItems, deployTargetsOf, recordDeployed } from "../src/brief.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";
import {
  ATTENTION_GATHER_MS,
  WAKE_MIN_INTERVAL_MS,
  emptyWakeQueue,
  enqueue,
  flushWake,
  resetBriefCache,
  resetFlushTimer,
} from "../src/wake-queue.js";

/** 起こす文の「いまの状態」の節 */
function briefSection(text: string): string {
  const at = text.indexOf("■ いまの状態");
  return at < 0 ? "" : text.slice(at);
}

const summary = {
  active_leases: [
    { id: "lse_aaaaaaaaaaaaaaaa", agent_id: "mac-a", task_id: "tsk_aaaaaaaaaaaaaaaa" },
    { id: "lse_bbbbbbbbbbbbbbbb", agent_id: "muse", task_id: null },
  ],
  agenda: { open_questions: 3, due: [] },
  prs_needing_attention: [{ ref: "sample-team-org/demo#7", state: "ci_failing" }],
};

function fakeCaps(
  files: Record<string, string>,
  revCounts: Record<string, string>,
  waiting: unknown[] = [],
) {
  const written: Record<string, string> = {};
  const fetch = (async (url: string) => {
    const body = url.endsWith("/v1/deploys")
      ? { deployed: {}, waiting }
      : url.endsWith("/v1/summary")
        ? summary
        : url.includes("/v1/tasks/")
          ? { title: "色の日記：台詞を差し替える" }
          : {};
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    processRun: async (argv: string[]) => {
      if (argv[0] === "printenv") return { exitCode: 0, stdout: "/home/t\n", stderr: "" };
      if (argv.includes("rev-parse")) return { exitCode: 0, stdout: "headsha\n", stderr: "" };
      if (argv.includes("rev-list")) {
        const range = argv.find((a) => a.includes("..")) ?? "";
        const path = argv[argv.length - 1] ?? "";
        return { exitCode: 0, stdout: `${revCounts[`${range} ${path}`] ?? "0"}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    fsRead: async (path: string) => {
      const v = written[path] ?? files[path];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
    fsWrite: async (path: string, text: string) => {
      written[path] = text;
    },
    sessionRoot: () => "/repo",
  } as unknown as Caps;
  return { caps, written };
}

describe("起こす文に添えるいまの状態 (FIX-68)", () => {
  beforeEach(() => {
    state.briefTitles = {};
    state.leaseMotion = {};
    state.execStatusCache = {
      lse_aaaaaaaaaaaaaaaa: {
        state: "working",
        since: "2026-11-29T11:00:00Z",
        lastActivityAt: "2026-11-29T12:40:00Z",
      },
    };
  });

  it("Worker の状態と経過、判断待ち、対応の要る PR、未デプロイ、mod の遅れを項目にする", async () => {
    const { caps } = fakeCaps(
      {
        "/home/t/.local/share/quartetto/deployed.json": JSON.stringify({
          hub: "h1",
          console: "c1",
        }),
        "/home/t/.claude/plugins/installed_plugins.json": JSON.stringify({
          plugins: { "quartetto-conductor@quartetto": [{ gitCommitSha: "installedsha" }] },
        }),
      },
      {
        "c1..origin/main packages/core": "2",
        "installedsha..origin/main plugins/quartetto-conductor": "1",
      },
    );
    const items = await briefItems(
      caps,
      "https://hub.example",
      "/repo",
      new Date("2026-11-29T12:45:00Z"),
    );
    expect(items).toEqual([
      {
        label: "Worker lse_aaaaaaaaaaaaaaaa（mac-a・色の日記：台詞を差し替える）",
        value: "working（1時間45分前から）",
      },
      { label: "Worker lse_bbbbbbbbbbbbbbbb（muse）", value: "不明" },
      { label: "判断待ち", value: "3 件" },
      { label: "対応の要る PR", value: "sample-team-org/demo#7 ci_failing" },
      { label: "未デプロイ", value: "Console 2 コミット" },
      { label: "mod", value: "origin/main より 1 コミット古い（起動し直しで入る）" },
    ]);
  });

  it("全部を出すのは起動し直しの後の最初だけで、以後は変わった項目だけ。変わらなければ節を出さない", async () => {
    const { caps } = fakeCaps({}, {});
    const sent: string[] = [];
    const withSubmit = {
      ...caps,
      promptSubmit: async (text: string) => {
        sent.push(text);
      },
    } as unknown as Caps;
    state.wakeQueue = emptyWakeQueue();
    state.conductorWorking = false;
    state.conductorUsageLimitUntil = null;
    resetBriefCache();
    resetFlushTimer();
    const t0 = Date.parse("2026-11-29T12:00:00Z");
    const attention = (ref: string, at: number) =>
      enqueue({ kind: "rule", ref, action: "open", category: "attention", text: ref }, at);
    attention("agd_1", t0);
    await flushWake(withSubmit, "https://hub.example", { now: t0 + ATTENTION_GATHER_MS });
    expect(briefSection(sent[0] ?? "")).toContain("■ いまの状態\n- Worker lse_aaaaaaaaaaaaaaaa");
    expect(briefSection(sent[0] ?? "")).toContain("- 判断待ち：3 件");
    // 何も変わらなければ節ごと出さない
    const t1 = t0 + ATTENTION_GATHER_MS + WAKE_MIN_INTERVAL_MS;
    attention("agd_2", t1 - ATTENTION_GATHER_MS);
    resetBriefCache();
    await flushWake(withSubmit, "https://hub.example", { now: t1 });
    expect(sent).toHaveLength(2);
    expect(briefSection(sent[1] ?? "")).toBe("");
    // Worker の状態が変わったら、その項目だけを「前 → 後」で出す
    state.execStatusCache = {
      lse_aaaaaaaaaaaaaaaa: { state: "finished", since: new Date(t1).toISOString() },
    };
    const t2 = t1 + WAKE_MIN_INTERVAL_MS;
    attention("agd_3", t2 - ATTENTION_GATHER_MS);
    resetBriefCache();
    await flushWake(withSubmit, "https://hub.example", { now: t2 });
    expect(briefSection(sent[2] ?? "")).toBe(
      "■ いまの状態（変わった分）\n- Worker lse_aaaaaaaaaaaaaaaa（mac-a・色の日記：台詞を差し替える）：working → finished（5分前から）",
    );
  });

  it("未デプロイの行に、数の後ろへデプロイ待ちのタスクを題と面で添える", async () => {
    const { caps } = fakeCaps(
      {
        "/home/t/.local/share/quartetto/deployed.json": JSON.stringify({ console: "c1" }),
      },
      { "c1..origin/main packages/core": "11" },
      [
        {
          task_id: "tsk_0123456789abcdef",
          title: "優先の順を戻す",
          surfaces: ["console"],
          commits: [],
        },
      ],
    );
    const items = await briefItems(caps, "https://hub.example", "/repo", new Date());
    expect(items.find((i) => i.label === "未デプロイ")?.value).toBe(
      "Console 11 コミット（デプロイ待ち：「優先の順を戻す」(Console)）",
    );
  });

  it("デプロイのコマンドの対象を見分け、通ったら HEAD を出した版として記録する", async () => {
    expect(deployTargetsOf("pnpm run deploy:hub && pnpm run deploy:console")).toEqual([
      "hub",
      "console",
    ]);
    expect(deployTargetsOf("pnpm verify")).toEqual([]);
    expect(
      deployTargetsOf("./quartetto deploy hub && ./quartetto deploy console --dry-run"),
    ).toEqual(["hub"]);
    expect(deployTargetsOf("pnpm deploy:hub --dry-run")).toEqual([]);
    expect(deployTargetsOf("echo deploy:console")).toEqual([]);
    const { caps, written } = fakeCaps({}, {});
    await recordDeployed(caps, "/repo", ["console"]);
    expect(JSON.parse(written["/home/t/.local/share/quartetto/deployed.json"] ?? "{}")).toEqual({
      console: "headsha",
    });
  });

  it("別の環境では標準のデプロイ記録を混ぜない", async () => {
    const { caps, written } = fakeCaps(
      { "/home/t/.local/share/quartetto/deployed.json": JSON.stringify({ hub: "other" }) },
      {},
    );
    const prev = state.runtimeDir;
    try {
      state.runtimeDir = "/home/t/testing/runtime";
      await recordDeployed(caps, "/repo", ["console"]);
      expect(JSON.parse(written["/home/t/testing/runtime/deployed.json"] ?? "{}")).toEqual({
        console: "headsha",
      });
      expect(written["/home/t/.local/share/quartetto/deployed.json"]).toBeUndefined();
    } finally {
      state.runtimeDir = prev;
    }
  });

  it("無視すると決めた workflow だけが落ちている PR は、対応の要る PR に出さない", async () => {
    const { caps } = fakeCaps({}, {});
    const base = caps.fetch;
    const withProjects = {
      ...caps,
      fetch: (async (url: string, init?: unknown) =>
        url.endsWith("/v1/projects")
          ? {
              ok: true,
              status: 200,
              text: JSON.stringify({
                items: [
                  { repo: "sample-team-org/demo", config: { ci_ignore_workflows: ["Format"] } },
                ],
              }),
            }
          : (base as unknown as (u: string, i?: unknown) => Promise<unknown>)(
              url,
              init,
            )) as unknown as HubFetch,
      processRun: async (argv: string[]) => {
        if (argv[0] === "gh")
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { state: "FAILURE", workflow: "Format" },
              { state: "SUCCESS", workflow: "Test" },
            ]),
            stderr: "",
          };
        return caps.processRun(argv);
      },
    } as unknown as Caps;
    const items = await briefItems(withProjects, "https://hub.example", null, new Date());
    expect(items.find((i) => i.label === "対応の要る PR")?.value).toBe("なし");
  });
});
