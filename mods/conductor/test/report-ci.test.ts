import type { ExecStatus, LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { failedJobTails, gateFinishedReport, newReportCiCache } from "../src/report-ci.js";
import { VERIFY_REPO } from "../src/verify-ci.js";
import { PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const HUB = "https://hub.example";

function ctx(repo: string | null = VERIFY_REPO): LeaseWithContext {
  return {
    lease: {
      id: "lse_0123456789abcdef",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_0123456789abcdef",
      external_ref: { brief_branch: "work/tsk_0123456789abcdef" },
    },
    executor: { id: "ex1", kind: "muse", capabilities: [], config: {} },
    project: { id: "demo", repo, config: { ...PROJECT_CONFIG } },
  } as unknown as LeaseWithContext;
}

function finished(sha: string = SHA): ExecStatus {
  return {
    state: "finished",
    report: {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "できました",
      pr: null,
      branch: "work/tsk_0123456789abcdef",
      questions: [],
      artifacts: [{ kind: "commit", ref: `https://github.com/${VERIFY_REPO}/commit/${sha}` }],
    },
  } as ExecStatus;
}

interface Fake {
  caps: Caps;
  /** verify/<sha> への push (CI の開始) の回数 */
  starts: () => number;
  calls: string[][];
}

/**
 * Hub の CI 記録が statuses の順に返る偽物。git は fetch とブランチ先頭 (= 報告の sha) と
 * verify への push・削除、gh は落ちた job の一覧とログを返す
 */
function fakeCaps(statuses: Record<string, unknown>[]): Fake {
  const calls: string[][] = [];
  let hubCalls = 0;
  const fetch = async (url: string) => {
    if (url.includes("/v1/ci/verify")) {
      const body = statuses[Math.min(hubCalls, statuses.length - 1)] ?? {};
      hubCalls++;
      return { status: 200, ok: true, text: JSON.stringify(body) };
    }
    return { status: 404, ok: false, text: "{}" };
  };
  const processRun = async (argv: readonly string[]) => {
    calls.push([...argv]);
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (argv[0] === "git" && argv[1] === "fetch") return ok();
    if (argv[0] === "git" && argv[1] === "rev-parse") return ok(`${SHA}\n`);
    if (argv[0] === "git") return ok();
    if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "list") {
      return ok(JSON.stringify([{ databaseId: 42, headSha: SHA, conclusion: "failure" }]));
    }
    if (argv[0] === "gh" && argv.includes("--json")) {
      return ok(
        JSON.stringify({
          jobs: [
            { name: "check-generated", conclusion: "failure" },
            { name: "test", conclusion: "success" },
          ],
        }),
      );
    }
    if (argv[0] === "gh" && argv.includes("--log-failed")) {
      const lines = Array.from(
        { length: 40 },
        (_, i) =>
          `check-generated\tRun check\t2026-12-12T00:00:00.0000000Z generated line ${i + 1}`,
      );
      return ok(lines.join("\n"));
    }
    return ok();
  };
  const caps = {
    fetch,
    processRun,
    sessionRoot: () => "/repo",
  } as unknown as Caps;
  return {
    caps,
    calls,
    starts: () =>
      calls.filter(
        (c) => c[0] === "git" && c[1] === "push" && c[3] === `${SHA}:refs/heads/verify/${SHA}`,
      ).length,
  };
}

describe("報告の受け取りの CI 関門", () => {
  it("CI が pending なら finished にならず、passed なら finished になる", async () => {
    const fake = fakeCaps([
      { status: "unknown" },
      { status: "pending" },
      { status: "passed", stage: "", tail: "" },
    ]);
    const cache = newReportCiCache();
    const first = await gateFinishedReport(fake.caps, HUB, ctx(), finished(), { cache });
    expect(first).toEqual({
      state: "working",
      note: `報告のコミット ${SHA} の CI を待っています`,
    });
    const second = await gateFinishedReport(fake.caps, HUB, ctx(), finished(), { cache });
    expect(second.state).toBe("working");
    const third = await gateFinishedReport(fake.caps, HUB, ctx(), finished(), { cache });
    expect(third.state).toBe("finished");
  });

  it("CI が failed なら needs_input で、questions に落ちた job の名前と出力の末尾30行が入る", async () => {
    const fake = fakeCaps([{ status: "failed", stage: "", tail: "checks で段を見る" }]);
    const out = await gateFinishedReport(fake.caps, HUB, ctx(), finished(), {
      cache: newReportCiCache(),
    });
    expect(out.state).toBe("needs_input");
    if (out.state !== "needs_input") throw new Error("needs_input ではない");
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]).toContain("check-generated");
    expect(out.questions[0]).toContain("generated line 40");
    expect(out.questions[0]).toContain("generated line 11");
    expect(out.questions[0]).not.toContain("generated line 10\n");
    // gh の読み方: verify/<sha> の run を引いて --log-failed を読む
    expect(fake.calls).toContainEqual([
      "gh",
      "run",
      "list",
      "-R",
      VERIFY_REPO,
      "--branch",
      `verify/${SHA}`,
      "--commit",
      SHA,
      "--json",
      "databaseId,headSha,conclusion",
      "--limit",
      "10",
    ]);
    expect(fake.calls.some((c) => c.includes("--log-failed"))).toBe(true);
  });

  it("同じ sha で何度呼んでも、CI を始める push は1回だけ", async () => {
    const fake = fakeCaps([
      { status: "unknown" },
      { status: "pending" },
      { status: "pending" },
      { status: "passed", stage: "", tail: "" },
    ]);
    const cache = newReportCiCache();
    for (let i = 0; i < 4; i++) {
      await gateFinishedReport(fake.caps, HUB, ctx(), finished(), { cache });
    }
    expect(fake.starts()).toBe(1);
    // 決まった後は結果を覚えていて、git も Hub も叩かない
    const callsBefore = fake.calls.length;
    const again = await gateFinishedReport(fake.caps, HUB, ctx(), finished(), { cache });
    expect(again.state).toBe("finished");
    expect(fake.calls.length).toBe(callsBefore);
    expect(fake.starts()).toBe(1);
  });

  it("CI を始められないときは finished で返り、確かめられなかった理由が付く", async () => {
    const calls: string[][] = [];
    const caps = {
      fetch: async () => ({
        status: 200,
        ok: true,
        text: JSON.stringify({ status: "unknown" }),
      }),
      processRun: async (argv: readonly string[]) => {
        calls.push([...argv]);
        if (argv[1] === "fetch" || argv[1] === "rev-parse") {
          return { exitCode: 0, stdout: argv[1] === "rev-parse" ? `${SHA}\n` : "", stderr: "" };
        }
        if (argv[1] === "push") return { exitCode: 1, stdout: "", stderr: "rejected" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      sessionRoot: () => "/repo",
    } as unknown as Caps;
    const out = await gateFinishedReport(caps, HUB, ctx(), finished(), {
      cache: newReportCiCache(),
    });
    expect(out.state).toBe("finished");
    if (out.state !== "finished") throw new Error("finished ではない");
    expect((out as { note?: string }).note).toContain("CI を確かめられなかった：");
    expect((out as { note?: string }).note).toContain("push に失敗");
  });

  it("Hub の結果を読めないときも finished で返り、理由が付く", async () => {
    const fake = fakeCaps([]);
    const caps = {
      ...(fake.caps as unknown as Record<string, unknown>),
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    } as unknown as Caps;
    const out = await gateFinishedReport(caps, HUB, ctx(), finished(), {
      cache: newReportCiCache(),
    });
    expect(out.state).toBe("finished");
    if (out.state !== "finished") throw new Error("finished ではない");
    expect((out as { note?: string }).note).toContain("CI を確かめられなかった：");
  });

  it("CI verify を使わないプロジェクトと、コミットの無い報告はそのまま finished", async () => {
    const fake = fakeCaps([{ status: "failed", stage: "test", tail: "ng" }]);
    const other = await gateFinishedReport(fake.caps, HUB, ctx("sample-team/other"), finished(), {
      cache: newReportCiCache(),
    });
    expect(other.state).toBe("finished");
    const noCommit = finished();
    if (noCommit.state === "finished") noCommit.report.artifacts = [];
    const out = await gateFinishedReport(fake.caps, HUB, ctx(), noCommit, {
      cache: newReportCiCache(),
    });
    expect(out.state).toBe("finished");
    expect(fake.starts()).toBe(0);
  });

  it("済みでない報告 (needs_input) は CI で止めない", async () => {
    const fake = fakeCaps([{ status: "failed", stage: "test", tail: "ng" }]);
    const report = finished();
    if (report.state === "finished") report.report.status = "needs_input";
    const out = await gateFinishedReport(fake.caps, HUB, ctx(), report, {
      cache: newReportCiCache(),
    });
    expect(out.state).toBe("finished");
    expect(fake.starts()).toBe(0);
  });
});

describe("failedJobTails", () => {
  it("job ごとに分けて末尾30行にし、時刻を落とす", () => {
    const log = [
      ...Array.from({ length: 35 }, (_, i) => `a\tstep\t2026-12-12T00:00:00.0Z a-${i + 1}`),
      "b\tstep\t2026-12-12T00:00:00.0Z b-1",
    ].join("\n");
    const tails = failedJobTails(log);
    expect(tails.map((t) => t.job)).toEqual(["a", "b"]);
    expect(tails[0]?.tail.split("\n")).toHaveLength(30);
    expect(tails[0]?.tail).toContain("a-35");
    expect(tails[0]?.tail).not.toContain("a-5\n");
    expect(tails[1]?.tail).toBe("b-1");
  });
});

describe("qt_exec_status の受け取り", () => {
  it("コミットの CI が pending の間は working、passed で finished になる", async () => {
    const { runExecTool } = await import("../src/exec-tools.js");
    const { clearReportCiCache } = await import("../src/report-ci.js");
    clearReportCiCache();
    const report = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "できました",
      pr: null,
      branch: "work/tsk_0123456789abcdef",
      questions: [],
      artifacts: [{ kind: "commit", ref: `https://github.com/${VERIFY_REPO}/commit/${SHA}` }],
    };
    let hubCalls = 0;
    const json = (body: unknown) => ({ status: 200, ok: true, text: JSON.stringify(body) });
    const fetch = async (url: string, init?: { method?: string }) => {
      if (url.includes("/v1/ci/verify")) {
        hubCalls++;
        return json(
          hubCalls === 1 ? { status: "unknown" } : { status: "passed", stage: "", tail: "" },
        );
      }
      if (url.includes("/v1/leases/"))
        return json({
          id: "lse_0123456789abcdef",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_0123456789abcdef",
          status: "active",
          external_ref: {
            task_url: "https://muse.ai/task/9",
            brief_branch: "work/tsk_0123456789abcdef",
            brief_pr: "none",
          },
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return json(
          resourceBody(url, {
            id: "ex1",
            kind: "muse",
            capabilities: [],
            config: {
              one_lease_per_project: false,
              ssh_host: "host-a",
              repo_root: "~/Documents/GitHub",
              mac_access: null,
            },
          }),
        );
      if (url.includes("/v1/projects/"))
        return json({ id: "demo", repo: VERIFY_REPO, config: { ...PROJECT_CONFIG } });
      if (url.includes("/v1/tasks/")) return json({ id: "tsk_0123456789abcdef", title: "タスク" });
      if (url.includes("/v1/artifacts")) return json({ items: [] });
      if (init?.method === "POST" || init?.method === "PUT") return json({ ok: true });
      return { status: 404, ok: false, text: "{}" };
    };
    const caps = {
      fetch: askedByHuman(fetch),
      processRun: async (argv: readonly string[]) => {
        if (argv[0] === "ssh") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ state: "done", report, last_messages: [] }),
            stderr: "",
          };
        }
        if (argv[0] === "git" && argv[1] === "rev-parse") {
          return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      toolCall: async (input: { tool: string }) => {
        if (input.tool.endsWith("list_commits")) return { result: [{ sha: SHA }] };
        return { result: { parents: [] } };
      },
      sessionRoot: () => "/repo",
    } as unknown as Caps;
    const first = (await runExecTool(caps, HUB, "qt_exec_status", {
      lease_id: "lse_0123456789abcdef",
    })) as { state: string; note?: string };
    expect(first.state).toBe("working");
    expect(first.note).toContain("CI を待っています");
    const second = (await runExecTool(caps, HUB, "qt_exec_status", {
      lease_id: "lse_0123456789abcdef",
    })) as { state: string };
    expect(second.state).toBe("finished");
    clearReportCiCache();
  });
});
