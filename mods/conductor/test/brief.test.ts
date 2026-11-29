import { beforeEach, describe, expect, it } from "vitest";
import { deployTargetsOf, recordDeployed, stateBrief, withBrief } from "../src/brief.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";

const summary = {
  active_leases: [
    { id: "lse_aaaaaaaaaaaaaaaa", executor_id: "mac01", task_id: "tsk_aaaaaaaaaaaaaaaa" },
    { id: "lse_bbbbbbbbbbbbbbbb", executor_id: "muse", task_id: null },
  ],
  agenda: { open_questions: 3, due: [] },
  prs_needing_attention: [{ ref: "sample-team-org/demo#7", state: "ci_failing" }],
};

function fakeCaps(files: Record<string, string>, revCounts: Record<string, string>) {
  const written: Record<string, string> = {};
  const fetch = (async (url: string) => {
    const body = url.endsWith("/v1/summary")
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

describe("通知に添える状態のブリーフ (FIX-68)", () => {
  beforeEach(() => {
    state.briefTitles = {};
    state.museStall = {};
    state.execStatusCache = {
      lse_aaaaaaaaaaaaaaaa: {
        state: "working",
        since: "2026-11-29T11:00:00Z",
        lastActivityAt: "2026-11-29T12:40:00Z",
      },
    };
  });

  it("Worker と実際の状態、判断待ち、対応の要る PR、未デプロイ、mod の遅れを出す", async () => {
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
    const text = await stateBrief(
      caps,
      "https://hub.example",
      "/repo",
      new Date("2026-11-29T12:45:00Z"),
    );
    expect(text).toContain("いまの状態（21:45）");
    expect(text).toContain(
      "lse_aaaaaaaaaaaaaaaa（mac01・色の日記：台詞を差し替える）working 1時間45分・最後の動き 5分前",
    );
    expect(text).toContain("lse_bbbbbbbbbbbbbbbb（muse）不明");
    expect(text).toContain("- 判断待ち：3 件");
    expect(text).toContain("sample-team-org/demo#7 ci_failing");
    expect(text).toContain("- 未デプロイ：Console 2 コミット");
    expect(text).not.toContain("Hub 0");
    expect(text).toContain("mod：origin/main より 1 コミット古い");
  });

  it("作業コピーの root が分からなければ文に添えない", async () => {
    const { caps } = fakeCaps({}, {});
    const noRoot = { ...caps, sessionRoot: undefined } as Caps;
    expect(await withBrief(noRoot, "https://hub.example", "[qt-wake] x")).toBe("[qt-wake] x");
    expect(await withBrief(caps, "https://hub.example", "[qt-wake] x")).toMatch(
      /^\[qt-wake\] x\n\nいまの状態/,
    );
  });

  it("デプロイのコマンドの対象を見分け、通ったら HEAD を出した版として記録する", async () => {
    expect(deployTargetsOf("pnpm run deploy:hub && pnpm run deploy:console")).toEqual([
      "hub",
      "console",
    ]);
    expect(deployTargetsOf("pnpm verify")).toEqual([]);
    const { caps, written } = fakeCaps({}, {});
    await recordDeployed(caps, "/repo", ["console"]);
    expect(JSON.parse(written["/home/t/.local/share/quartetto/deployed.json"] ?? "{}")).toEqual({
      console: "headsha",
    });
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
                items: [{ repo: "sample-team-org/demo", config: { ci_ignore_workflows: ["Format"] } }],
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
    const text = await stateBrief(withProjects, "https://hub.example", null, new Date());
    expect(text).not.toContain("sample-team-org/demo#7");
  });
});
