// 落ちた Worker が作業フォルダに残した変更をパッチへ退かす段 (docs/design/worker-lifecycle.md の7節)
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { runExecTool } from "../src/exec-tools.js";
import { leftoverSalvageScript } from "../src/leftover-work.js";
import { state } from "../src/state.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const HUB = "https://hub.example";
const LEASE = "lse_bbbbbbbbbbbbbbbb";
const PREV = "lse_9804759355534fb4";
const TASK = "tsk_2dda2fe4a9904da4";
const WORKDIR = "/Users/user/Documents/GitHub/demo";
const PATCH = `/Users/user/.local/share/quartetto/salvage/${PREV}-20261205112000.patch`;
const SESSION = "session_01EQdUt6wFCtyjnYvabAQFLg";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

interface Opts {
  /** Hub の lease の一覧 (新しい順)。今の lease は足さなくてよい */
  leases?: Record<string, unknown>[];
  branch?: string;
  salvageFails?: boolean;
}

function prevLease(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: PREV,
    task_id: TASK,
    status: "released",
    release_reason: "cancelled",
    external_ref: { workdir: WORKDIR, brief_branch: "main" },
    ...patch,
  };
}

function fakeCaps(opts: Opts = {}) {
  const scripts: string[] = [];
  const messages: string[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    if (method === "PATCH")
      return jsonResponse(200, { id: LEASE, external_ref: body.external_ref_patch });
    if (method === "POST" && url.endsWith("/release"))
      return jsonResponse(200, { id: LEASE, status: "released", ...body });
    if (method === "POST" && url.endsWith("/v1/leases"))
      return jsonResponse(201, { id: LEASE, agent_id: "ex1", project_id: "demo" });
    if (url.includes("/v1/leases?")) {
      const self = { id: LEASE, task_id: TASK, status: "active", external_ref: {} };
      return jsonResponse(200, { items: [self, ...(opts.leases ?? [])] });
    }
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: LEASE,
        agent_id: "ex1",
        host_id: "mac-a",
        project_id: "demo",
        task_id: TASK,
        external_ref: {},
      });
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(url, {
          id: "ex1",
          kind: "claude-local",
          capabilities: [],
          config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac-b" },
        }),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, {
        id: "demo",
        repo: "https://github.com/void2610/demo",
        config: { ...PROJECT_CONFIG, branch_policy: { mode: "direct", base: "main" } },
      });
    if (url.includes("/v1/artifacts")) return jsonResponse(200, { items: [] });
    if (url.includes("/v1/tasks"))
      return jsonResponse(200, { id: TASK, title: "タスク", status: "in_progress" });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const toolCall = async (input: { tool?: string; message?: string }) => {
    if (input.tool?.endsWith("send_message") && input.message) messages.push(input.message);
    return { result: [{ type: "text", text: "{}" }] };
  };
  const processRun = async (argv: readonly string[]) => {
    const script = argv[2] ?? "";
    scripts.push(script);
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (script === "printenv HOME") return ok("/Users/user\n");
    if (script.includes("QT_NO_REPO"))
      return ok(`QT_HOME=/Users/user\nQT_CHANGES=1\nQT_BRANCH=${opts.branch ?? "main"}\n`);
    if (script.includes("QT_SALVAGED"))
      return opts.salvageFails
        ? { exitCode: 1, stdout: "", stderr: "cp: index: Permission denied" }
        : ok(`QT_SALVAGED=${PATCH}\nQT_LEFT=0\n`);
    if (script.includes("QT_SERVED_NONE")) return ok("QT_SERVED_NONE\n");
    if (script.includes("QT_WP_"))
      return ok(
        "QT_WP_DIR=/Users/user/.local/share/quartetto/worker-plugin/abc/plugins/quartetto-worker\nQT_WP_SHA=abc\nQT_WP_READY\n",
      );
    if (script.includes("echo QT_STARTED")) return ok("TRUST_CREATED\nQT_STARTED\n");
    if (script.includes("grep -o")) return ok(`https://claude.ai/code/${SESSION}\n`);
    return ok("");
  };
  const caps = { fetch: askedByHuman(fetch), toolCall, processRun } as unknown as Caps;
  return { caps, scripts, messages };
}

const start = (caps: Caps) =>
  runExecTool(caps, HUB, "qt_exec_start", {
    project_id: "demo",
    agent_id: "ex1",
    host_id: "mac-a",
    task_id: TASK,
    goal: "目的",
    acceptance: ["条件"],
  }) as Promise<{
    external_ref?: Record<string, unknown>;
    error?: string;
    code?: string;
    prepare?: { step: string; note: string }[];
  }>;

const salvaged = (scripts: string[]) => scripts.some((s) => s.includes("QT_SALVAGED"));
const started = (scripts: string[]) => scripts.some((s) => s.includes("echo QT_STARTED"));

beforeEach(() => {
  state.execStatusCache = {};
  state.leaseEpoch = {};
});

describe("leftover-work の段", () => {
  it("同じタスクの前の lease が残した変更はパッチに写して戻し、起動して指示書にパッチの場所を入れる", async () => {
    const { caps, scripts, messages } = fakeCaps({ leases: [prevLease()] });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(salvaged(scripts)).toBe(true);
    expect(started(scripts)).toBe(true);
    // 戻した後に起動する
    expect(scripts.findIndex((s) => s.includes("QT_SALVAGED"))).toBeLessThan(
      scripts.findIndex((s) => s.includes("echo QT_STARTED")),
    );
    expect(messages[0]).toContain(PATCH);
    expect(messages[0]).toContain(PREV);
    expect(out.prepare).toEqual([
      {
        step: "leftover-work",
        note: `前の lease ${PREV} が残した未コミットの変更 1 件を ${PATCH} に写し、${WORKDIR} を戻しました`,
      },
    ]);
    expect(out.external_ref).toMatchObject({ salvaged_patch: PATCH, salvaged_from_lease: PREV });
  });

  it("別のタスクの lease が残した変更なら、作業フォルダに触らずに断る", async () => {
    const { caps, scripts } = fakeCaps({
      leases: [prevLease({ task_id: "tsk_ffffffffffffffff" })],
    });
    const out = await start(caps);
    expect(out.code).toBe("needs_input");
    expect(out.error).toContain("別のタスク");
    expect(salvaged(scripts)).toBe(false);
    expect(started(scripts)).toBe(false);
  });

  it("どの lease のものか分からない変更 (人間の変更) なら、作業フォルダに触らずに断る", async () => {
    for (const leases of [
      [],
      [prevLease({ release_reason: "closed" })],
      [prevLease({ external_ref: { workdir: "/Users/user/elsewhere" } })],
    ]) {
      const { caps, scripts } = fakeCaps({ leases });
      const out = await start(caps);
      expect(out.code).toBe("needs_input");
      expect(out.error).toContain("同じタスクの前の Worker のものと決められない");
      expect(salvaged(scripts)).toBe(false);
      expect(started(scripts)).toBe(false);
    }
  });

  it("パッチに写せなかったら起動を断る (戻すのは写せた後だけ)", async () => {
    const { caps, scripts } = fakeCaps({ leases: [prevLease()], salvageFails: true });
    const out = await start(caps);
    expect(out.code).toBe("needs_input");
    expect(out.error).toContain("パッチに写せなかった");
    expect(started(scripts)).toBe(false);
    const script = leftoverSalvageScript(WORKDIR, PREV);
    expect(script.startsWith("set -e")).toBe(true);
    expect(script.indexOf("git apply --check -R")).toBeLessThan(script.indexOf("git reset"));
    expect(script.indexOf('test -s "$patch"')).toBeLessThan(script.indexOf("git reset"));
  });

  it("前の Worker の作業ブランチのままの書きかけは写さず、アダプターの続きの再開に任せる", async () => {
    const branch = "work/tsk_2dda2fe4a9904da4";
    const { caps, scripts } = fakeCaps({
      branch,
      leases: [prevLease({ external_ref: { workdir: WORKDIR, brief_branch: branch } })],
    });
    await start(caps);
    expect(salvaged(scripts)).toBe(false);
    expect(started(scripts)).toBe(true);
  });
});
