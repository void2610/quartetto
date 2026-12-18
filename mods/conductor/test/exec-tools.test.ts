import { buildBrief } from "@quartetto/core/pure/brief";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { beforeEach, describe, expect, it } from "vitest";
import { verifyFinished } from "../src/adapters/verify.js";
import { closeCancelledTaskLeases } from "../src/cancelled-leases.js";
import type { Caps } from "../src/caps.js";
import { COMPANION_SCAN_SCRIPT } from "../src/companion-processes.js";
import {
  EXEC_TOOLS,
  PRE_COMMIT_BRIEF_CONSTRAINT,
  acceptanceBranchLines,
  adoptReportedBranch,
  briefConstraintsFor,
  runExecTool,
  settleFinished,
} from "../src/exec-tools.js";
import { state } from "../src/state.js";
import { AGENT_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";
import { startFixtureWorker } from "./worker-start-fixture.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

interface Post {
  url: string;
  body: Record<string, unknown>;
}

/** Hub の最小限の偽物。アダプターの無い kind を返すため、開始は lease 作成までで止まる */
function fakeCaps(): { caps: Caps; posts: Post[] } {
  const posts: Post[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      posts.push({ url, body });
      if (url.endsWith("/v1/tasks"))
        return jsonResponse(201, { id: "tsk_aaaaaaaaaaaaaaaa", ...body });
      if (url.endsWith("/v1/starts/dispatch"))
        return jsonResponse(201, {
          id: "lse_bbbbbbbbbbbbbbbb",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: body.task_id,
          external_ref: { runner_request_id: "reserved" },
        });
    }
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
      });
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(url, { id: "ex1", kind: "no-such-kind", capabilities: [], config: {} }),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, {
        id: "demo",
        repo: "https://example.invalid/demo",
        config: { ...PROJECT_CONFIG },
      });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const caps = { fetch: askedByHuman(fetch) } as unknown as Caps;
  return { caps, posts };
}

/** branch_policy を持つプロジェクトで claude-cloud の開始まで通す偽 Caps (FIX-26) */
function fakeCapsWithPolicy(
  config: Record<string, unknown>,
  local?: { stdout: string },
  prArtifacts: { data: Record<string, unknown> }[] = [],
  agent?: Record<string, unknown>,
  taskData?: Record<string, unknown>,
): {
  caps: Caps;
  patches: { url: string; body: Record<string, unknown> }[];
  prompts: string[];
  models: (string | undefined)[];
} {
  const patches: { url: string; body: Record<string, unknown> }[] = [];
  const prompts: string[] = [];
  const models: (string | undefined)[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    if (method === "PATCH") {
      patches.push({ url, body });
      return jsonResponse(200, { id: "lse_bbbbbbbbbbbbbbbb", ...body });
    }
    if (method === "POST" && url.endsWith("/v1/organizer/tokens"))
      return jsonResponse(201, { id: "tok_1", token: "qto_secret_value" });
    if (method === "POST" && url.endsWith("/v1/leases"))
      return jsonResponse(201, {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        ...(agent?.kind === "claude-api" ? { provider_id: "anthropic" } : {}),
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
      });
    if (url.includes("/v1/artifacts")) return jsonResponse(200, { items: prArtifacts });
    if (method === "POST" && url.endsWith("/release")) {
      patches.push({ url, body });
      return jsonResponse(200, { id: "lse_bbbbbbbbbbbbbbbb", status: "released", ...body });
    }
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        ...(agent?.kind === "claude-api" ? { provider_id: "anthropic" } : {}),
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
      });
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(
          url,
          (agent as
            | {
                id: string;
                kind: string;
                capabilities?: string[];
                config?: Record<string, unknown>;
              }
            | undefined) ??
            (local
              ? {
                  id: "ex1",
                  kind: "claude-local",
                  capabilities: [],
                  config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-b" },
                }
              : {
                  id: "ex1",
                  kind: "claude-cloud",
                  capabilities: [],
                  config: { ...AGENT_CONFIG["claude-cloud"], environment_id: "env-1" },
                }),
        ),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, { id: "demo", repo: "https://github.com/sample-team/demo", config });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, {
        id: "tsk_aaaaaaaaaaaaaaaa",
        title: "タスク",
        ...(taskData ? { data: taskData } : {}),
      });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
    if (input.tool.endsWith("create_session")) {
      prompts.push(String(input.prompt ?? ""));
      models.push(input.model as string | undefined);
      return {
        result: [{ type: "text", text: JSON.stringify({ ccr: { session_id: "sess-1" } }) }],
      };
    }
    return { result: [{ type: "text", text: JSON.stringify({ ccr: {} }) }] };
  };
  const processRun = async (argv: readonly string[]) => ({
    exitCode: 0,
    stdout:
      argv[2] === "printenv HOME"
        ? "/Users/user\n"
        : String(argv.at(-1)).includes('printf %s "$HOME"')
          ? "/Users/user"
          : (local?.stdout ?? ""),
    stderr: "",
  });
  const caps = { fetch: askedByHuman(fetch), toolCall, processRun } as unknown as Caps;
  return { caps, patches, prompts, models };
}

describe("受け入れ条件のブランチと PR の行", () => {
  it("ブランチ名や PR の出し方を書いた行だけを拾う", () => {
    expect(
      acceptanceBranchLines([
        "work/tsk_… のブランチで PR を出す",
        "PR を作り CI が通る",
        "QT-PR に従う",
        "PR #440 のレビュー指摘 2 件を直す",
        "pnpm verify が通る",
      ]),
    ).toEqual(["work/tsk_… のブランチで PR を出す", "PR を作り CI が通る", "QT-PR に従う"]);
  });

  it("(d) 「テスト」で始まる行は、テストの中身を書いた行なので受け入れ条件の検めで断られない", async () => {
    const line =
      "テスト 3 件：(a) 報告のブランチが `<QT-BRANCH>-main` なら finished になり、brief_branch がその名前に変わる";
    expect(acceptanceBranchLines([line])).toEqual([]);
    const { caps } = fakeCapsWithPolicy({ branch_policy: { mode: "direct", base: "main" } });
    for (const tool of ["qt_exec_start", "qt_exec_assign"]) {
      const out = (await runExecTool(caps, "https://hub.example", tool, {
        project_id: "demo",
        from_lease_id: "lse_aaaaaaaaaaaaaaaa",
        goal: "目的",
        acceptance: [line],
      })) as { error?: { code?: string; message?: string } };
      expect(out.error?.message ?? "").not.toContain("受け入れ条件にブランチや PR");
    }
  });

  it("qt_exec_start と qt_exec_assign はその行があると lease を取らずに断る", async () => {
    const { caps, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "direct", base: "main" },
    });
    for (const tool of ["qt_exec_start", "qt_exec_assign"]) {
      const out = (await runExecTool(caps, "https://hub.example", tool, {
        project_id: "demo",
        from_lease_id: "lse_aaaaaaaaaaaaaaaa",
        goal: "目的",
        acceptance: ["work/tsk_aaaaaaaaaaaaaaaa のブランチで PR を出す"],
      })) as { error?: { code?: string; message?: string } };
      expect(out.error?.code).toBe("validation_failed");
      expect(out.error?.message).toContain("受け入れ条件にブランチや PR");
    }
    expect(prompts).toHaveLength(0);
  });
});

describe("qt_exec_start (FIX-08)", () => {
  it("自動選択では Claude の共有枠を除き、並列指定を Hub に引き継ぐ", async () => {
    const { caps, posts } = fakeCaps();
    await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "quartetto",
      goal: "目的",
      acceptance: ["条件"],
      parallel: true,
    });
    const body = posts.find((p) => p.url.endsWith("/v1/starts/dispatch"))?.body;
    expect(body).toMatchObject({ parallel: true });
    expect(body).not.toHaveProperty("exclude_pool_id");
    expect(body).not.toHaveProperty("agent_id");
  });

  it("task_id は必須ではない", () => {
    const def = EXEC_TOOLS.find((d) => d.name === "qt_exec_start");
    expect(def?.inputSchema.required).not.toContain("task_id");
  });

  it("FIX-26 (PJ-05): direct では QT-BRANCH は base、QT-PR は none", async () => {
    const { caps, patches, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "direct", base: "main" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("main");
    expect(out.external_ref?.brief_pr).toBe("none");
    expect(prompts[0]).toContain("QT-BRANCH: main");
    expect(prompts[0]).toContain("QT-PR: none");
    expect(patches).toHaveLength(1);
  });

  it("direct + worker_push: task で枝を名指ししないときは work/<taskId>、QT-PR は none", async () => {
    const { caps, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "direct", base: "main", worker_push: "task" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("work/tsk_aaaaaaaaaaaaaaaa");
    expect(out.external_ref?.brief_pr).toBe("none");
    expect(prompts[0]).toContain("QT-BRANCH: work/tsk_aaaaaaaaaaaaaaaa");
    expect(prompts[0]).toContain("QT-PR: none");
  });

  it("direct + worker_push 省略で枝を名指ししないときは base、QT-PR は none", async () => {
    const { caps, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "direct", base: "main" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("main");
    expect(out.external_ref?.brief_pr).toBe("none");
    expect(prompts[0]).toContain("QT-BRANCH: main");
    expect(prompts[0]).toContain("QT-PR: none");
  });

  it.each([undefined, "task"] as const)(
    "direct (worker_push: %s) で枝を名指ししたときは名指しの枝を使う",
    async (worker_push) => {
      const { caps, prompts } = fakeCapsWithPolicy({
        branch_policy: { mode: "direct", base: "main", worker_push },
      });
      const out = (await startFixtureWorker(caps, "https://hub.example", {
        project_id: "demo",
        agent_id: "ex1",
        host_id: "mac-a",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        goal: "目的",
        acceptance: ["条件"],
        branch: "feat/named",
      })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
      expect(out.external_ref?.brief_branch).toBe("feat/named");
      expect(out.external_ref?.brief_pr).toBe("none");
      expect(prompts[0]).toContain("QT-BRANCH: feat/named");
      expect(prompts[0]).toContain("QT-PR: none");
    },
  );

  it("direct で base 以外のブランチを明示し、そのタスクの PR がその枝を使っていれば PR の続きにする (QT-PR は open)", async () => {
    const { caps, prompts } = fakeCapsWithPolicy(
      { branch_policy: { mode: "direct", base: "main" } },
      undefined,
      [{ data: { branch: "feat/windows-wsl-host" } }],
    );
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
      branch: "feat/windows-wsl-host",
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("feat/windows-wsl-host");
    expect(out.external_ref?.brief_pr).toBe("open");
    expect(prompts[0]).toContain("QT-BRANCH: feat/windows-wsl-host");
    expect(prompts[0]).toContain("QT-PR: open");
  });

  it("direct で PR の無い作業の枝を明示したら、PR を作らずその枝に push させる (QT-PR は none)", async () => {
    const { caps, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "direct", base: "main" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
      branch: "work/tsk_aaaaaaaaaaaaaaaa",
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("work/tsk_aaaaaaaaaaaaaaaa");
    expect(out.external_ref?.brief_pr).toBe("none");
    expect(prompts[0]).toContain("QT-BRANCH: work/tsk_aaaaaaaaaaaaaaaa");
    expect(prompts[0]).toContain("QT-PR: none");
  });

  it("FIX-26 (PJ-05): pr では QT-BRANCH は作業ブランチ、QT-PR は open (下書きにしない)", async () => {
    const { caps, prompts } = fakeCapsWithPolicy({
      branch_policy: { mode: "pr", base: "main" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
      branch: "work/feature",
    })) as { external_ref?: { brief_branch?: string; brief_pr?: string } };
    expect(out.external_ref?.brief_branch).toBe("work/feature");
    expect(out.external_ref?.brief_pr).toBe("open");
    expect(prompts[0]).toContain("QT-BRANCH: work/feature");
    expect(prompts[0]).toContain("QT-PR: open");
  });

  it("そのタスクの PR がすでに既定名のブランチを使っていれば、lease ごとの別名にする", async () => {
    const { caps, prompts } = fakeCapsWithPolicy(PROJECT_CONFIG, undefined, [
      { data: { branch: "work/tsk_aaaaaaaaaaaaaaaa" } },
    ]);
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { external_ref?: { brief_branch?: string } };
    expect(out.external_ref?.brief_branch).toBe("work/tsk_aaaaaaaaaaaaaaaa-bbbbbbbb");
    expect(prompts[0]).toContain("QT-BRANCH: work/tsk_aaaaaaaaaaaaaaaa-bbbbbbbb");
  });

  it("branch を明示すれば、PR のあるブランチでもそのまま使う", async () => {
    const { caps } = fakeCapsWithPolicy(PROJECT_CONFIG, undefined, [
      { data: { branch: "work/tsk_aaaaaaaaaaaaaaaa" } },
    ]);
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
      branch: "work/tsk_aaaaaaaaaaaaaaaa",
    })) as { external_ref?: { brief_branch?: string } };
    expect(out.external_ref?.brief_branch).toBe("work/tsk_aaaaaaaaaaaaaaaa");
  });

  it("qt_exec_set_branch は lease の brief_branch を更新する", async () => {
    const { caps, patches } = fakeCapsWithPolicy(PROJECT_CONFIG);
    await runExecTool(caps, "https://hub.example", "qt_exec_set_branch", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      branch: "work/tsk_aaaaaaaaaaaaaaaa-cause",
    });
    expect(patches[0]?.body).toEqual({
      external_ref_patch: { brief_branch: "work/tsk_aaaaaaaaaaaaaaaa-cause" },
    });
  });

  it("qt_exec_set_branch は direct で PR の使う枝を指したら QT-PR を open、PR の無い枝なら none にする", async () => {
    const withPr = fakeCapsWithPolicy(
      { branch_policy: { mode: "direct", base: "main" } },
      undefined,
      [{ data: { branch: "feat/windows-wsl-host" } }],
    );
    await runExecTool(withPr.caps, "https://hub.example", "qt_exec_set_branch", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      branch: "feat/windows-wsl-host",
    });
    expect(withPr.patches[0]?.body).toEqual({
      external_ref_patch: { brief_branch: "feat/windows-wsl-host", brief_pr: "open" },
    });
    const noPr = fakeCapsWithPolicy({ branch_policy: { mode: "direct", base: "main" } });
    await runExecTool(noPr.caps, "https://hub.example", "qt_exec_set_branch", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      branch: "work/tsk_aaaaaaaaaaaaaaaa",
    });
    expect(noPr.patches[0]?.body).toEqual({
      external_ref_patch: { brief_branch: "work/tsk_aaaaaaaaaaaaaaaa", brief_pr: "none" },
    });
  });

  it("(a) 報告のブランチが `<QT-BRANCH>-main` なら finished になり、brief_branch がその名前に変わる", async () => {
    const patches: { url: string; body: Record<string, unknown> }[] = [];
    const events: Record<string, unknown>[] = [];
    const config = { branch_policy: { mode: "direct", base: "main", worker_push: "task" } };
    const fetch = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      if (method === "PATCH") {
        patches.push({ url, body });
        return jsonResponse(200, { id: "lse_bbbbbbbbbbbbbbbb", ...body });
      }
      if (method === "POST" && url.endsWith("/v1/events")) {
        events.push(body);
        return jsonResponse(201, { seq: 1 });
      }
      if (url.includes("/v1/artifacts")) return jsonResponse(200, { items: [] });
      if (url.includes("/v1/leases/"))
        return jsonResponse(200, {
          id: "lse_bbbbbbbbbbbbbbbb",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_aaaaaaaaaaaaaaaa",
          external_ref: { brief_branch: "work/tsk_aaaaaaaaaaaaaaaa", brief_pr: "none" },
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return jsonResponse(
          200,
          resourceBody(url, { id: "ex1", kind: "claude-cloud", capabilities: [], config: {} }),
        );
      if (url.includes("/v1/projects/"))
        return jsonResponse(200, {
          id: "demo",
          repo: "https://github.com/sample-team/demo",
          config,
        });
      if (url.includes("/v1/tasks/"))
        return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
      return jsonResponse(404, { error: { code: "not_found", message: url } });
    };
    // コミットは別名の枝にだけある。元の枝で確かめると見つからない
    const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
      const value = input.tool.endsWith("list_commits")
        ? [{ sha: input.sha === "work/tsk_aaaaaaaaaaaaaaaa-main" ? "bbbb2222" : "aaaa1111" }]
        : { parents: [] };
      return { result: [{ type: "text", text: JSON.stringify({ ccr: value }) }] };
    };
    const caps = { fetch, toolCall } as unknown as Caps;
    const ctx: LeaseWithContext = {
      lease: {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        external_ref: { brief_branch: "work/tsk_aaaaaaaaaaaaaaaa", brief_pr: "none" },
      },
      worker: { id: "ex1", kind: "claude-cloud", capabilities: [], config: {} },
      project: { id: "demo", repo: "https://github.com/sample-team/demo", config },
      task: { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" },
    };
    const text = [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_bbbbbbbbbbbbbbbb",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        status: "done",
        summary: "main の上に作り直して別名へ push しました",
        branch: "work/tsk_aaaaaaaaaaaaaaaa-main",
        questions: [],
        artifacts: [{ kind: "commit", ref: "bbbb2222" }],
      }),
      "```",
    ].join("\n");
    const status = await verifyFinished(caps.toolCall, ctx, text);
    expect(status.state).toBe("finished");
    await adoptReportedBranch(caps, "https://hub.example", ctx, status);
    expect(patches[0]?.body).toEqual({
      external_ref_patch: { brief_branch: "work/tsk_aaaaaaaaaaaaaaaa-main", brief_pr: "none" },
    });
    expect(ctx.lease.external_ref?.brief_branch).toBe("work/tsk_aaaaaaaaaaaaaaaa-main");
    expect(events).toEqual([
      {
        type: "lease.branch_adopted",
        lease_id: "lse_bbbbbbbbbbbbbbbb",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        payload: {
          from: "work/tsk_aaaaaaaaaaaaaaaa",
          to: "work/tsk_aaaaaaaaaaaaaaaa-main",
          source: "report",
        },
      },
    ]);
  });

  it("FIX-26: branch_policy が無ければ補わず、開始をエラーで止める", async () => {
    const { caps, prompts, patches } = fakeCapsWithPolicy({});
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { error?: { message?: string }; external_ref?: unknown };
    expect(out.error?.message).toContain("config.branch_policy が無いか形が違う");
    expect(out.external_ref).toBeUndefined();
    // 推し量った QT-PR で Worker を始めない
    expect(prompts).toHaveLength(0);
    // 取った lease は返してから誤りにする (取ったまま残さない)
    const release = patches.find((p) => p.url.endsWith("/v1/leases/lse_bbbbbbbbbbbbbbbb/release"));
    expect(String(release?.body.reason)).toMatch(/^config_missing: /);
  });

  it.each([
    [{}, "sonnet"],
    [{ work_kind: "code" }, "sonnet"],
    [{ work_kind: "research" }, "opus"],
    [{ work_kind: "docs" }, "opus"],
    [{ work_kind: "research", model: "sonnet" }, "sonnet"],
  ])(
    "Worker のモデルは work_kind (既定 code) と明示の model で決まる: %j → %s",
    async (extra, want) => {
      const { caps, models } = fakeCapsWithPolicy(PROJECT_CONFIG);
      const out = (await startFixtureWorker(caps, "https://hub.example", {
        project_id: "demo",
        agent_id: "ex1",
        host_id: "mac-a",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        goal: "目的",
        acceptance: ["条件"],
        ...extra,
      })) as { external_ref?: { model?: string } };
      expect(models[0]).toBe(want);
      expect(out.external_ref?.model).toBe(want);
    },
  );

  it("互換 API のモデルを作業種別の別名で上書きせず Hub と呼び出し元へ返す", async () => {
    const model = "provider/model-x:free";
    const { caps, patches } = fakeCapsWithPolicy(PROJECT_CONFIG, undefined, [], {
      id: "ex1",
      kind: "claude-api",
      capabilities: [],
      config: {
        ...AGENT_CONFIG["claude-api"],
        base_url: "https://example.com/anthropic",
        model,
      },
    });
    const out = await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      work_kind: "research",
      goal: "目的",
      acceptance: ["条件"],
    });
    expect(out).toMatchObject({ external_ref: { model, work_kind: "research" } });
    expect(patches.at(-1)?.body).toMatchObject({ external_ref_patch: { model } });
  });

  it("Claude の別名を受けないアダプターの lease には work_kind のモデルを控えず、動かすモデルを残す", async () => {
    const { caps } = fakeCapsWithPolicy(PROJECT_CONFIG, undefined, [], {
      id: "ex1",
      kind: "antigravity",
      capabilities: [],
      config: { ...AGENT_CONFIG.antigravity, platform: "linux", model: "gemini-4-neon-high" },
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { external_ref?: { model?: string; work_kind?: string }; error?: unknown };
    expect(out.error).toBeUndefined();
    expect(out.external_ref?.model).toBe("gemini-4-neon-high");
    expect(out.external_ref?.work_kind).toBe("code");
  });

  it("未知の work_kind は検証で弾く", async () => {
    const { caps } = fakeCapsWithPolicy(PROJECT_CONFIG);
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "demo",
      goal: "目的",
      acceptance: ["条件"],
      work_kind: "design",
    })) as { error?: { code?: string } };
    expect(out.error?.code).toBe("validation_failed");
  });

  it("9.3: claude-local が作業フォルダの汚れで起動しなかったときは code: needs_input を返す", async () => {
    const { caps, patches } = fakeCapsWithPolicy(PROJECT_CONFIG, {
      stdout: "QT_DIRTY changes=2\n",
    });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { code?: string; error?: string };
    expect(out.code).toBe("needs_input");
    expect(out.error).toContain("未コミットの変更が 2 件");
    // FIX-64: 起動しなかった lease は返却し、エージェントを塞がない
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toContain("/v1/leases/lse_bbbbbbbbbbbbbbbb/release");
    expect(String(patches[0]?.body.reason)).toMatch(/^start_failed: /);
  });

  it("対応するアダプターがないエージェントでも取得した lease を返す", async () => {
    const { caps, patches } = fakeCapsWithPolicy(PROJECT_CONFIG, undefined, [], {
      id: "ex1",
      kind: "unknown",
      config: {},
      capabilities: [],
    });
    await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    });
    expect(patches.at(-1)?.url).toContain("/release");
    expect(patches.at(-1)?.body.reason).toMatch(/^start_failed: /);
  });

  it("Unity の枠がいっぱいの Mac では、Unity のプロジェクトの Worker を始めず lease を返す", async () => {
    const BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
    const stdout = [
      `QT_MEM=${16 * 1024 ** 3}`,
      "QT_UNITY_PROJECT=1",
      "QT_PS",
      `100 3145728 ${BIN} -batchMode -projectPath /ci/a -runTests`,
      `101 2097152 ${BIN} -batchMode -projectPath /ci/b -runTests`,
    ].join("\n");
    const { caps, patches, prompts } = fakeCapsWithPolicy(PROJECT_CONFIG, { stdout });
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "目的",
      acceptance: ["条件"],
    })) as { code?: string; error?: string };
    expect(out.code).toBe("unity_slots_full");
    expect(out.error).toContain("枠 (2) がいっぱい");
    expect(prompts).toHaveLength(0);
    expect(patches[0]?.body).toMatchObject({
      external_ref_patch: {
        workload_check: {
          outcome: "block",
          label: "Unity",
          usedMb: 8192,
          budgetMb: 10240,
          estimateMb: 4096,
          matchedBy: "ProjectSettings/ProjectVersion.txt",
        },
      },
    });
    expect(patches[1]?.url).toContain("/release");
    expect(String(patches[1]?.body.reason)).toMatch(/^unity_slots_full: /);
  });

  it("quartetto の改善は、task_id が無ければ goal からタスクを作って lease に結ぶ", async () => {
    const { caps, posts } = fakeCaps();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "quartetto",
      goal: "一行目のタイトル\n詳細の説明",
      acceptance: ["条件1"],
    })) as { lease?: { id: string }; error?: unknown };
    const taskPost = posts.find((p) => p.url.endsWith("/v1/tasks"));
    expect(taskPost?.body.title).toBe("一行目のタイトル");
    const leasePost = posts.find((p) => p.url.endsWith("/v1/starts/dispatch"));
    expect(leasePost?.body.task_id).toBe("tsk_aaaaaaaaaaaaaaaa");
    expect(out.lease?.id).toBe("lse_bbbbbbbbbbbbbbbb");
  });

  it("quartetto 以外は、人間の発言に結びつかない作業に Worker を付けず、タスクも lease も作らない", async () => {
    const { caps, posts } = fakeCaps();
    const noTask = (await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "demo",
      goal: "頼まれていない作業",
      acceptance: ["条件1"],
    })) as { error?: { code?: string; message?: string } };
    expect(noTask.error?.code).toBe("not_asked_by_human");
    expect(
      posts.some((p) => p.url.endsWith("/v1/tasks") || p.url.endsWith("/v1/starts/dispatch")),
    ).toBe(false);
  });

  it("host_id を渡せば lease を取るときに Hub へ渡し、渡さなければ送らない", async () => {
    const { caps, posts } = fakeCaps();
    await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "demo",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      agent_id: "muse",
      host_id: "mac-b",
      goal: "台を決めて始める",
      acceptance: ["条件1"],
    });
    await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "demo",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "台を決めずに始める",
      acceptance: ["条件1"],
    });
    const leasePosts = posts.filter((p) => p.url.endsWith("/v1/starts/dispatch"));
    expect(leasePosts.map((p) => p.body.host_id)).toEqual(["mac-b", undefined]);
  });
});

describe("qt_exec_send の deny (許可のカード)", () => {
  it("スキーマに deny があり、approve と deny の同時指定はエラー", async () => {
    const def = EXEC_TOOLS.find((d) => d.name === "qt_exec_send");
    expect(def?.inputSchema.properties).toHaveProperty("deny");
    const { caps } = fakeCaps();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      approve: true,
      deny: true,
    })) as { error?: { message?: string } };
    expect(out.error?.message).toContain("同時に指定できません");
  });

  it("muse アダプターへ deny: true で qt-muse deny を呼ぶ", async () => {
    const calls: string[][] = [];
    const posts: Record<string, unknown>[] = [];
    const fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST" && init.body) posts.push(JSON.parse(init.body));
      if (url.includes("/v1/leases/"))
        return jsonResponse(200, {
          id: "lse_bbbbbbbbbbbbbbbb",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_aaaaaaaaaaaaaaaa",
          external_ref: { task_url: "https://muse.ai/task/9" },
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return jsonResponse(
          200,
          resourceBody(url, {
            id: "ex1",
            kind: "muse",
            capabilities: [],
            config: { ...AGENT_CONFIG.muse, ssh_host: "mac-b" },
          }),
        );
      if (url.includes("/v1/projects/"))
        return jsonResponse(200, { id: "demo", repo: null, config: { ...PROJECT_CONFIG } });
      if (url.includes("/v1/tasks/"))
        return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
      return jsonResponse(404, { error: { code: "not_found", message: url } });
    };
    const caps = {
      fetch: askedByHuman(fetch),
      processRun: async (argv: readonly string[]) => {
        calls.push([...argv]);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
      toolCall: async () => ({}),
    } as unknown as Caps;
    const out = await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      deny: true,
    });
    expect(out).toEqual({ ok: true });
    expect(calls.flat().join(" ")).toContain("deny");
    expect(posts).toContainEqual(
      expect.objectContaining({
        type: "worker.status",
        payload: expect.objectContaining({ state: "working" }),
      }),
    );
  });

  it("approve: true で押したカードとボタンを Hub の出来事に残す", async () => {
    const posts: Record<string, unknown>[] = [];
    const fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST" && init.body) posts.push(JSON.parse(init.body));
      if (url.includes("/v1/leases/"))
        return jsonResponse(200, {
          id: "lse_bbbbbbbbbbbbbbbb",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_aaaaaaaaaaaaaaaa",
          external_ref: { task_url: "https://muse.ai/task/9" },
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return jsonResponse(
          200,
          resourceBody(url, {
            id: "ex1",
            kind: "muse",
            capabilities: [],
            config: { ...AGENT_CONFIG.muse, ssh_host: "mac-b" },
          }),
        );
      if (url.includes("/v1/projects/"))
        return jsonResponse(200, { id: "demo", repo: null, config: { ...PROJECT_CONFIG } });
      if (url.includes("/v1/tasks/"))
        return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
      return jsonResponse(404, { error: { code: "not_found", message: url } });
    };
    const caps = {
      fetch: askedByHuman(fetch),
      processRun: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          card_kind:
            "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可 このサイトで常に許可 許可しない",
          button: "一度だけ許可",
        }),
        stderr: "",
      }),
      toolCall: async () => ({}),
    } as unknown as Caps;
    const out = await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      approve: true,
    });
    expect(out).toEqual({
      ok: true,
      card_kind:
        "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可 このサイトで常に許可 許可しない",
      button: "一度だけ許可",
    });
    expect(posts).toContainEqual(
      expect.objectContaining({
        type: "lease.watch",
        lease_id: "lse_bbbbbbbbbbbbbbbb",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        payload: expect.objectContaining({
          action: "permission_approved",
          card_kind:
            "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可 このサイトで常に許可 許可しない",
          button: "一度だけ許可",
        }),
      }),
    );
  });

  it("deny に対応しない kind ではエラーを返す", async () => {
    const { caps } = fakeCapsWithPolicy(PROJECT_CONFIG);
    // claude-cloud アダプターには deny が無い
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      deny: true,
    })) as { error?: { message?: string } };
    expect(out.error?.message).toContain("許可を断る操作に対応していません");
  });
});

/** close と cancel の順序を見る偽 Caps。ssh のスクリプトと道具の呼び出しを1つの log に並べる */
function fakeLifecycleCaps(opts: {
  kind: "claude-local" | "muse";
  dirty?: string;
  psOut?: string;
  psFails?: boolean;
  /** qt-muse status の出力 */
  museStatus?: string;
  /** Hub の動いている lease の一覧 (既定は閉じる lease だけ) */
  activeLeases?: { id: string; project_id: string; task_id?: string }[];
  /** タスクの状態 (既定は in_progress) */
  taskStatus?: string;
  /** 人間の最後の操作と前面のアプリの読み取りの出力 */
  humanScan?: string;
  /** qt-muse archive が先頭から何回失敗するか */
  archiveFails?: number;
}): { caps: Caps; log: string[]; releases: Record<string, unknown>[] } {
  const log: string[] = [];
  const releases: Record<string, unknown>[] = [];
  const externalRef =
    opts.kind === "muse"
      ? { task_url: "https://muse.ai/thread/t-1" }
      : {
          session_id: "session_x",
          workdir: "/Users/user/Documents/GitHub/demo",
          branch: "main",
          branch_created: false,
        };
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST" && url.endsWith("/release")) {
      releases.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
      log.push("release");
      return jsonResponse(200, { id: "lse_bbbbbbbbbbbbbbbb", status: "released" });
    }
    if (url.includes("/v1/leases?"))
      return jsonResponse(200, {
        items: opts.activeLeases ?? [{ id: "lse_bbbbbbbbbbbbbbbb", project_id: "demo" }],
      });
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        external_ref: externalRef,
      });
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(url, {
          id: "ex1",
          kind: opts.kind,
          capabilities: [],
          config: { ...AGENT_CONFIG[opts.kind], ssh_host: "mac-b" },
        }),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { ...PROJECT_CONFIG },
      });
    if (url.includes("/v1/tasks?status=cancelled"))
      return jsonResponse(200, {
        items:
          opts.taskStatus === "cancelled"
            ? [{ id: "tsk_aaaaaaaaaaaaaaaa", status: "cancelled" }]
            : [],
      });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, {
        id: "tsk_aaaaaaaaaaaaaaaa",
        title: "タスク",
        status: opts.taskStatus ?? "in_progress",
        updated_at: "2026-12-04T08:12:00Z",
      });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
    log.push(input.tool.replace("mcp__claude-code-remote__", ""));
    return { result: [{ type: "text", text: "{}" }] };
  };
  const processRun = async (argv: readonly string[]) => {
    const script = argv[2] ?? "";
    // qt-muse は引数ごとに引用符で包んで ssh に渡る
    const muse = script.replace(/'/g, "");
    if (muse.includes("qt-muse status")) {
      log.push("qt-muse status");
      return { exitCode: 0, stdout: opts.museStatus ?? '{"state":"running"}\n', stderr: "" };
    }
    if (muse.includes("qt-muse archive")) {
      log.push("qt-muse archive");
      if (log.filter((l) => l === "qt-muse archive").length <= (opts.archiveFails ?? 0))
        return { exitCode: 1, stdout: '{"state":"failed","error":"消えません"}\n', stderr: "" };
      return { exitCode: 0, stdout: '{"ok":true,"archived":true}\n', stderr: "" };
    }
    if (muse.includes("qt-muse cancel")) {
      log.push("qt-muse cancel");
      return { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" };
    }
    if (script.includes("status --porcelain")) {
      log.push("unpushed-check");
      return { exitCode: 0, stdout: opts.dirty ?? "dirty=0 unpushed=0\n", stderr: "" };
    }
    if (script === "printenv HOME") return { exitCode: 0, stdout: "/Users/user\n", stderr: "" };
    if (script === "uname -s") return { exitCode: 0, stdout: "Darwin\n", stderr: "" };
    if (script.includes("QT_IDLE"))
      return { exitCode: 0, stdout: opts.humanScan ?? "", stderr: "" };
    if (script === COMPANION_SCAN_SCRIPT) {
      log.push("ps");
      return opts.psFails
        ? { exitCode: 1, stdout: "", stderr: "ps failed" }
        : { exitCode: 0, stdout: opts.psOut ?? "", stderr: "" };
    }
    if (script.includes("kill -TERM")) log.push("kill");
    if (script.includes("echo QT_CANCELLED")) log.push("bootout");
    if (script.includes("echo QT_CLOSED")) log.push("restore-folder");
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return {
    caps: { fetch: askedByHuman(fetch), toolCall, processRun } as unknown as Caps,
    log,
    releases,
  };
}

describe("準備と後片付け (docs/design/worker-lifecycle.md)", () => {
  const UNITY =
    "500 1 /Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity -projectPath /Users/user/Documents/GitHub/demo -launchedByUloop\n";

  it("close は未 push があれば、何も片付けず lease も返さずに needs_input を返す", async () => {
    const { caps, log } = fakeLifecycleCaps({
      kind: "claude-local",
      dirty: "dirty=1 unpushed=0\n",
      psOut: UNITY,
    });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { error?: { code: string; message: string } };
    expect(out.error?.code).toBe("needs_input");
    expect(log).toEqual(["unpushed-check"]);
  });

  it("close は Worker と一体の Unity を閉じてから、セッションを閉じて作業フォルダを戻す", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const { caps, log } = fakeLifecycleCaps({ kind: "claude-local", psOut: UNITY });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { ok?: boolean; cleanup?: { step: string; ok: boolean; note: string | null }[] };
    expect(log).toEqual([
      "unpushed-check",
      "ps",
      "kill",
      "archive_session",
      "restore-folder",
      "release",
    ]);
    expect(out.cleanup).toEqual([
      { step: "companion-processes", ok: true, note: "閉じた: unity-editor (pid 500)" },
      {
        step: "claude-session",
        ok: true,
        note: "セッションのアーカイブを依頼しました（反映は未確認） (session_x)",
      },
    ]);
  });

  it("close は Unity の確認に失敗しても閉じ切り、失敗を結果に残す", async () => {
    const { caps, log } = fakeLifecycleCaps({ kind: "claude-local", psFails: true });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { ok?: boolean; cleanup?: { step: string; ok: boolean }[] };
    expect(out.ok).toBe(true);
    expect(out.cleanup?.[0]).toMatchObject({ step: "companion-processes", ok: false });
    expect(out.cleanup?.[1]).toMatchObject({ step: "claude-session", ok: true });
    expect(log.slice(-2)).toEqual(["restore-folder", "release"]);
  });

  it("cancel は動いている Worker を先に止めてから、Unity を閉じる", async () => {
    const { caps, log, releases } = fakeLifecycleCaps({ kind: "claude-local", psOut: UNITY });
    await runExecTool(caps, "https://hub.example", "qt_exec_cancel", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    });
    expect(log).toEqual([
      "interrupt_session",
      "bootout",
      "ps",
      "kill",
      "archive_session",
      "release",
    ]);
    expect(releases[0]?.reason).toBe("cancelled");
  });

  it("Muse のサブチャットのアーカイブが1回落ちたら、もう1回だけやり直す", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const once = fakeLifecycleCaps({ kind: "muse", archiveFails: 1 });
    const out = (await runExecTool(once.caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; ok: boolean; note: string | null }[] };
    expect(once.log).toEqual(["ps", "qt-muse archive", "qt-muse archive", "release"]);
    expect(out.cleanup?.find((c) => c.step === "muse-thread")?.ok).toBe(true);
    const twice = fakeLifecycleCaps({ kind: "muse", archiveFails: 2 });
    const failed = (await runExecTool(twice.caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; ok: boolean; note: string | null }[] };
    expect(twice.log).toEqual(["ps", "qt-muse archive", "qt-muse archive", "release"]);
    expect(failed.cleanup?.find((c) => c.step === "muse-thread")?.ok).toBe(false);
  });

  it("Muse の lease は close でも cancel でもサブチャットをアーカイブする", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const closed = fakeLifecycleCaps({ kind: "muse" });
    const out = (await runExecTool(closed.caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; note: string | null }[] };
    expect(closed.log).toEqual(["ps", "qt-muse archive", "release"]);
    expect(out.cleanup?.find((c) => c.step === "muse-thread")?.note).toContain(
      "アーカイブしました",
    );
    const cancelled = fakeLifecycleCaps({ kind: "muse" });
    await runExecTool(cancelled.caps, "https://hub.example", "qt_exec_cancel", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    });
    expect(cancelled.log).toEqual(["qt-muse cancel", "ps", "qt-muse archive", "release"]);
  });

  it("Muse の lease を閉じると、Muse がプロジェクトの本クローンで uloop から開いた Unity も閉じる", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const { caps, log } = fakeLifecycleCaps({ kind: "muse", psOut: UNITY });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; ok: boolean; note: string | null }[] };
    expect(log).toEqual(["ps", "kill", "qt-muse archive", "release"]);
    expect(out.cleanup?.[0]).toEqual({
      step: "muse-unity",
      ok: true,
      note: "閉じた: mac-b の Unity (pid 500)",
    });
  });

  it("同じプロジェクトでほかの lease が動いていれば、Muse の lease を閉じても Unity は閉じない", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const { caps, log } = fakeLifecycleCaps({
      kind: "muse",
      psOut: UNITY,
      activeLeases: [
        { id: "lse_bbbbbbbbbbbbbbbb", project_id: "demo" },
        { id: "lse_cccccccccccccccc", project_id: "demo" },
      ],
    });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; note: string | null }[] };
    expect(log).toEqual(["qt-muse archive", "release"]);
    expect(out.cleanup?.[0]?.note).toContain("lse_cccccccccccccccc");
  });

  it("人間が Unity を前面にして最近操作していれば、Muse の lease を閉じても Unity は閉じない", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const { caps, log } = fakeLifecycleCaps({
      kind: "muse",
      psOut: UNITY,
      humanScan: 'QT_IDLE=60\nQT_FRONT="LSDisplayName"="Unity"\n',
    });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { cleanup?: { step: string; note: string | null }[] };
    expect(log).toEqual(["qt-muse archive", "release"]);
    expect(out.cleanup?.[0]?.note).toBe("mac-b で人間が Unity を使っているので閉じない");
  });
});

describe("close の返却の理由 (docs/design/task-state.md)", () => {
  beforeEach(() => {
    state.execStatusCache = {};
    state.leaseEpoch = {};
  });

  it("済んだ報告の無いまま閉じると、返却の理由を stopped にする", async () => {
    const { caps, releases, log } = fakeLifecycleCaps({ kind: "muse" });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as { ok?: boolean; reason?: string };
    expect(out.ok).toBe(true);
    expect(out.reason).toBe("stopped");
    expect(releases[0]?.reason).toBe("stopped");
    // 閉じる前 (アーカイブの前) にいまの状態を引き直す
    expect(log).toEqual(["qt-muse status", "ps", "qt-muse archive", "release"]);
  });

  it("見回りで finished を見ていれば、引き直さずに closed で返す", async () => {
    state.execStatusCache = { lse_bbbbbbbbbbbbbbbb: { state: "finished" } };
    const { caps, releases, log } = fakeLifecycleCaps({ kind: "muse" });
    await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    });
    expect(releases[0]?.reason).toBe("closed");
    expect(log).not.toContain("qt-muse status");
  });

  it("見回りの前に届いた済んだ報告も、閉じる前に引き直して closed で返す", async () => {
    const report = {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      status: "done",
      summary: "済んだ",
    };
    const { caps, releases } = fakeLifecycleCaps({
      kind: "muse",
      museStatus: `${JSON.stringify({ state: "done", report })}\n`,
    });
    await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    });
    expect(releases[0]?.reason).toBe("closed");
  });

  it("いまの状態が引けなければ、済んでいないものとして stopped で返す", async () => {
    const { caps, releases } = fakeLifecycleCaps({ kind: "muse", museStatus: "壊れた出力" });
    await runExecTool(caps, "https://hub.example", "qt_exec_close", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    });
    expect(releases[0]?.reason).toBe("stopped");
  });
});

describe("settleFinished", () => {
  const reporting = { state: "working", note: "済んだ\n```qt-report\n{}\n```" };
  const sequence = (items: ({ state: string; note?: string } | null)[]) => {
    let i = 0;
    return async () => items[Math.min(i++, items.length - 1)] ?? null;
  };

  it("報告を書き終えてターンが閉じる前なら、finished になるまで待つ", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const ok = await settleFinished(sequence([reporting, reporting, { state: "finished" }]), sleep);
    expect(ok).toBe(true);
    expect(sleeps).toHaveLength(2);
  });

  it("報告の無い作業中は待たずに済んでいないと返す", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const ok = await settleFinished(sequence([{ state: "working", note: "読んでいる" }]), sleep);
    expect(ok).toBe(false);
    expect(sleeps).toHaveLength(0);
  });

  it("待っても閉じなければ、回数の上限で済んでいないと返す", async () => {
    let n = 0;
    const ok = await settleFinished(
      sequence([reporting]),
      async () => {
        n++;
      },
      3,
    );
    expect(ok).toBe(false);
    expect(n).toBe(3);
  });
});

describe("briefConstraintsFor", () => {
  it("pre-commit の行の後に、呼んだ側の制約を載せる (プロジェクトの決まりは段が載せる)", () => {
    expect(briefConstraintsFor({ constraints: ["シナリオは変えない"] })).toEqual([
      PRE_COMMIT_BRIEF_CONSTRAINT,
      "シナリオは変えない",
    ]);
  });

  it("呼んだ側の制約が無くても、pre-commit の行だけは常に入る", () => {
    expect(briefConstraintsFor({})).toEqual([PRE_COMMIT_BRIEF_CONSTRAINT]);
  });

  it("組み立てた指示書の制約に、pre-commit を手で流す行が入る", () => {
    const brief = buildBrief({
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      branch: "work/tsk_aaaaaaaaaaaaaaaa",
      pr: "none",
      goal: "目的",
      acceptance: ["条件"],
      constraints: briefConstraintsFor({}),
    });
    expect(brief).toContain(`- ${PRE_COMMIT_BRIEF_CONSTRAINT}`);
    expect(brief).toContain("`git config --local --get core.hooksPath`");
    expect(brief).toContain("pre-commit があれば `sh <そのパス>` で手で流す");
    expect(brief).toContain("報告の summary に、流したことと結果を 1 行で書く");
  });
});

describe("返却済み lease への qt_exec_send / qt_exec_status", () => {
  function releasedCaps(status: string, stdout?: string): { caps: Caps; sent: string[] } {
    const sent: string[] = [];
    const fetch = async (url: string) => {
      if (url.includes("/v1/leases/"))
        return jsonResponse(200, {
          id: "lse_bbbbbbbbbbbbbbbb",
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_aaaaaaaaaaaaaaaa",
          status,
          released_at: "2026-12-04T03:27:00Z",
          release_reason: "closed",
          external_ref: { task_url: "https://muse.ai/task/9" },
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return jsonResponse(
          200,
          resourceBody(url, {
            id: "ex1",
            kind: "muse",
            capabilities: [],
            config: { ...AGENT_CONFIG.muse, ssh_host: "mac-b" },
          }),
        );
      if (url.includes("/v1/projects/"))
        return jsonResponse(200, { id: "demo", repo: null, config: { ...PROJECT_CONFIG } });
      if (url.includes("/v1/tasks/"))
        return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
      return jsonResponse(404, { error: { code: "not_found", message: url } });
    };
    const caps = {
      fetch: askedByHuman(fetch),
      processRun: async (argv: readonly string[]) => {
        sent.push(argv.join(" "));
        return {
          exitCode: 0,
          stdout: stdout ?? JSON.stringify({ ok: true, state: "running" }),
          stderr: "",
        };
      },
      toolCall: async () => ({}),
    } as unknown as Caps;
    return { caps, sent };
  }

  it("released なら送らずエラー。時刻・理由・付け直し方が入る", async () => {
    const { caps, sent } = releasedCaps("released");
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      text: "CI が落ちています",
    })) as { ok?: boolean; error?: { code?: string; message?: string } };
    expect(out.ok).toBeUndefined();
    expect(out.error?.code).toBe("lease_released");
    expect(out.error?.message).toContain("2026-12-04T03:27:00Z");
    expect(out.error?.message).toContain("closed");
    expect(out.error?.message).toContain("qt_exec_start");
    expect(out.error?.message).toContain("qt_exec_assign");
    expect(sent).toEqual([]);
  });

  it("active なら今までどおり送る", async () => {
    const { caps, sent } = releasedCaps("active");
    const out = await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      text: "続きです",
    });
    expect(out).toEqual({ ok: true });
    expect(sent.length).toBeGreaterThan(0);
  });

  it("qt_exec_status の panel_state unknown では他スレッドの活動項目の文を返さない", async () => {
    const { caps } = releasedCaps(
      "active",
      JSON.stringify({
        state: "needs_input",
        last_messages: ["自分:\n\n指示書"],
        panel_status: "unknown",
        panel_state: "unknown",
        stop_visible: false,
        busy: null,
        thread_open_items: null,
        panel_active_lines: ["cd ~/workspace/other && pnpm test を実行していますは実行中です。"],
        panel_active_last: "cd ~/workspace/other && pnpm test を実行していますは実行中です。",
      }),
    );
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_status", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as Record<string, unknown>;
    expect(out).toMatchObject({
      state: "working",
      note: "Muse の返事待ち (最後の発言は Conductor)",
      panel_status: "unknown",
      panel_state: "unknown",
      busy: null,
      thread_open_items: null,
      panel_active_last: null,
    });
    expect(JSON.stringify(out)).not.toContain("workspace/other");
  });

  it("released の status は閉じていることと時刻・理由を返す", async () => {
    const { caps } = releasedCaps("released");
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_status", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
    })) as Record<string, unknown>;
    expect(out.lease_released).toBe(true);
    expect(out.released_at).toBe("2026-12-04T03:27:00Z");
    expect(out.release_reason).toBe("closed");
    expect(String(out.lease_closed_note)).toContain("qt_exec_start");
  });
});

describe("取り消されたタスクの lease (docs/design/task-state.md 7節)", () => {
  const active = [
    { id: "lse_bbbbbbbbbbbbbbbb", project_id: "demo", task_id: "tsk_aaaaaaaaaaaaaaaa" },
  ];
  beforeEach(() => {
    state.cancelledLeasesAt = null;
  });

  it("見回りは取り消されたタスクの lease を、片付け → アダプターの close → task_cancelled で閉じる", async () => {
    const { caps, log, releases } = fakeLifecycleCaps({
      kind: "muse",
      taskStatus: "cancelled",
      activeLeases: active,
    });
    const out = await closeCancelledTaskLeases(caps, "https://hub.example");
    expect(out).toHaveLength(1);
    expect(out[0]?.ok).toBe(true);
    expect(log).toContain("qt-muse archive");
    expect(log.at(-1)).toBe("release");
    expect(releases).toEqual([{ reason: "task_cancelled" }]);
    // 10分経つまでは洗い直さない
    expect(await closeCancelledTaskLeases(caps, "https://hub.example")).toEqual([]);
  });

  it("取り消されていないタスクの lease は閉じない", async () => {
    const { caps, releases } = fakeLifecycleCaps({ kind: "muse", activeLeases: active });
    expect(await closeCancelledTaskLeases(caps, "https://hub.example")).toEqual([]);
    expect(releases).toEqual([]);
  });

  it("qt_exec_send は取り消されたタスクの lease には送らずエラーを返す", async () => {
    const { caps, log } = fakeLifecycleCaps({ kind: "muse", taskStatus: "cancelled" });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_send", {
      lease_id: "lse_bbbbbbbbbbbbbbbb",
      text: "続けて",
    })) as { error?: { code?: string; message?: string } };
    expect(out.error?.code).toBe("task_cancelled");
    expect(out.error?.message).toContain("2026-12-04T08:12:00Z");
    expect(log).toEqual([]);
  });
});

describe("整理役の lease の開始と報告", () => {
  it("pr 方針のプロジェクトでも QT-BRANCH は base、QT-PR は none で、コード作業の制約を入れない", async () => {
    const stdout =
      "QT_WORKDIR=/home/user/.local/share/quartetto/workdirs/demo-lse_bbbbbbbbbbbbbbbb\nQT_TOKEN_PLACED\n";
    const { caps, patches } = fakeCapsWithPolicy(
      PROJECT_CONFIG,
      { stdout },
      [],
      {
        id: "ex1",
        kind: "codex",
        capabilities: [],
        config: { ...AGENT_CONFIG.codex, platform: "darwin" },
      },
      { organizer: true },
    );
    const out = (await startFixtureWorker(caps, "https://hub.example", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      goal: "# 記憶の整理役",
      acceptance: ["organizer_run の記録が Hub に残る"],
      constraints: ["コミット・push・PR をしない"],
      work_kind: "docs",
    })) as {
      external_ref?: Record<string, unknown>;
      error?: string;
    };
    expect(out.error).toBeUndefined();
    expect(out.external_ref).toMatchObject({
      organizer: true,
      brief_branch: "main",
      brief_pr: "none",
      organizer_token_id: "tok_1",
    });
    expect(patches.at(-1)?.body).toMatchObject({ external_ref_patch: { organizer: true } });
  });

  it("コミットも PR も無い整理役の報告は、ブランチ base のままで検証を通る", async () => {
    const ctx: LeaseWithContext = {
      lease: {
        id: "lse_bbbbbbbbbbbbbbbb",
        agent_id: "ex1",
        host_id: "mac-a",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        external_ref: { organizer: true, brief_branch: "main", brief_pr: "none" },
      },
      worker: { id: "ex1", kind: "codex", capabilities: [], config: {} },
      project: { id: "demo", repo: "https://github.com/sample-team/demo", config: PROJECT_CONFIG },
      task: { id: "tsk_aaaaaaaaaaaaaaaa", title: "記憶の整理役", data: { organizer: true } },
    };
    const text = [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_bbbbbbbbbbbbbbbb",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        status: "done",
        summary: "整理しました",
        pr: null,
        branch: "main",
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    const status = await verifyFinished(async () => ({ result: [] }), ctx, text);
    expect(status.state).toBe("finished");
  });
});
