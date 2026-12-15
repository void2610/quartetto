import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { createClaudeLocalAdapter } from "../src/adapters/claude-local.js";
import type { Caps } from "../src/caps.js";
import {
  type CompanionKindDef,
  closeCompanionProcesses,
  companionPids,
  registerCompanionKind,
} from "../src/companion-processes.js";
import { EXEC_TOOLS, runExecTool } from "../src/exec-tools.js";
import { HubRequestError } from "../src/hub-client.js";
import { AGENT_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

const OLD_LEASE = "lse_1111111111111111";
const NEW_LEASE = "lse_2222222222222222";

function fakeHub(opts: { active?: boolean; legacy?: boolean; kind?: string } = {}) {
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const old = {
    id: OLD_LEASE,
    agent_id: "ex1",
    host_id: "mac-a",
    project_id: "demo",
    task_id: "tsk_0000000000000001",
    status: opts.active ? "active" : "released",
    external_ref: opts.legacy ? { session_id: "sess-1" } : { runner_request_id: "previous" },
  };
  const fetch = async (
    url: string,
    init: { method: string; body?: string } = { method: "GET" },
  ) => {
    const body = JSON.parse(init.body ?? "{}");
    calls.push({ method: init.method, url, body });
    if (url.endsWith(`/v1/leases/${OLD_LEASE}`)) return jsonResponse(200, old);
    if (url.endsWith("/v1/starts/previous"))
      return jsonResponse(200, {
        lease_id: OLD_LEASE,
        task_id: old.task_id,
        kind: opts.kind ?? "claude",
        status: opts.active ? "running" : "finished",
      });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, { id: "tsk_0000000000000002", title: "次のタスク" });
    if (init.method === "POST" && url.endsWith("/v1/starts/dispatch"))
      return jsonResponse(201, {
        id: NEW_LEASE,
        ...body,
        external_ref: { runner_request_id: "next" },
      });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  return { caps: { fetch: askedByHuman(fetch) } as unknown as Caps, calls };
}

describe("qt_exec_assign (worker-reuse)", () => {
  it("道具として登録されている", () => {
    const def = EXEC_TOOLS.find((d) => d.name === "qt_exec_assign");
    expect(def?.inputSchema.required).toContain("from_lease_id");
  });

  it("前の会話と担当を指定して新しい Runner の依頼を登録する", async () => {
    const { caps, calls } = fakeHub();
    const out = await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      task_id: "tsk_0000000000000002",
      goal: "次の目的",
      acceptance: ["次の条件"],
      branch: "work/next",
    });
    expect(out).toMatchObject({
      lease: { id: NEW_LEASE },
      runner_status: "queued",
      assigned_from_lease_id: OLD_LEASE,
    });
    expect(calls.filter((c) => c.method !== "GET")).toMatchObject([
      {
        method: "POST",
        url: "https://hub.example/v1/starts/dispatch",
        body: {
          project_id: "demo",
          agent_id: "ex1",
          host_id: "mac-a",
          task_id: "tsk_0000000000000002",
          start: {
            from_lease_id: OLD_LEASE,
            goal: "次の目的",
            acceptance: ["次の条件"],
            branch: "work/next",
          },
        },
      },
    ]);
  });

  it("quartetto 以外で task_id が無ければ、タスクを作らず旧 lease も返さずに断る", async () => {
    const { caps, calls } = fakeHub();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      goal: "人間が頼んでいない作業\n詳細",
      acceptance: ["条件"],
    })) as { error?: { code?: string } };
    expect(out.error?.code).toBe("not_asked_by_human");
    expect(calls.some((c) => c.url.endsWith("/v1/tasks") && c.method === "POST")).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/release"))).toBe(false);
  });

  it("別のプロジェクトを指定したら、旧 lease を返さずにエラーにする", async () => {
    const { caps, calls } = fakeHub();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      project_id: "other-project",
      goal: "目的",
      acceptance: ["条件"],
    })) as { error?: { code?: string } };
    expect(out.error?.code).toBe("validation_failed");
    expect(calls.some((c) => c.url.includes("/release"))).toBe(false);
  });

  it.each([
    [{ active: true }, "stale_base"],
    [{ legacy: true }, "lease_owner"],
    [{ kind: "muse" }, "validation_failed"],
  ] as const)("引き継げない作業 %j は新しい依頼を作らず断る", async (opts, code) => {
    const { caps, calls } = fakeHub(opts);
    const out = await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      task_id: "tsk_0000000000000002",
      goal: "目的",
      acceptance: ["条件"],
    });
    expect(out).toMatchObject({ error: { code } });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("claude-local の assign", () => {
  const newCtx: LeaseWithContext = {
    lease: {
      id: NEW_LEASE,
      agent_id: "mac-b",
      task_id: "tsk_0000000000000002",
      external_ref: {
        session_id: "session_abc",
        workdir: "/Users/user/Documents/GitHub/demo",
        branch: "work/old",
        branch_created: true,
        host_label: "io.quartetto.host-lse_1111111111111111",
      },
    },
    worker: {
      id: "mac-b",
      kind: "claude-local",
      capabilities: [],
      config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-b" },
    },
    project: {
      id: "demo",
      repo: "https://github.com/sample-team/demo",
      config: { ...PROJECT_CONFIG },
    },
    task: { id: "tsk_0000000000000002", title: "次のタスク" },
  };

  function fakeLocal(assignOut: string) {
    const scripts: string[] = [];
    const sent: Record<string, unknown>[] = [];
    const caps = {
      processRun: async (argv: readonly string[]) => {
        const script = argv[2] ?? "";
        scripts.push(script);
        if (script.includes("QT_ASSIGNED")) return { exitCode: 0, stdout: assignOut, stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      toolCall: async (input: { tool: string } & Record<string, unknown>) => {
        if (input.tool.endsWith("send_message")) sent.push(input);
        return { result: [{ type: "text", text: JSON.stringify({ ccr: {} }) }] };
      },
    } as unknown as Caps;
    return { caps, scripts, sent };
  }

  it("spawn せず、ブランチを切り替えて同じセッションへ指示書を送る", async () => {
    const { caps, scripts, sent } = fakeLocal("Switched to a new branch\nQT_ASSIGNED\n");
    const adapter = createClaudeLocalAdapter(caps);
    const brief =
      "QT-LEASE: lse_2222222222222222\nQT-TASK: tsk_0000000000000002\nQT-BRANCH: work/next\nQT-PR: draft\n";
    const out = await adapter.assign?.(newCtx, brief);
    expect(out?.external_ref).toMatchObject({ session_id: "session_abc", branch: "work/next" });
    expect(scripts.join("\n")).not.toContain("remote-control --spawn");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.session_id).toBe("session_abc");
    expect(sent[0]?.message).toBe(brief);
  });

  it("作業フォルダが汚れていれば needs_input で止め、指示書は送らない", async () => {
    const { caps, sent } = fakeLocal("QT_DIRTY changes=2\n");
    const adapter = createClaudeLocalAdapter(caps);
    const brief = "QT-BRANCH: work/next\nQT-PR: draft\n";
    const err = await adapter.assign?.(newCtx, brief).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubRequestError);
    expect((err as HubRequestError).code).toBe("needs_input");
    expect(sent).toHaveLength(0);
  });
});

// --- companion processes ---
const WORK = "/work/app";
const UNITY_BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
const PS = [
  `100 1 ${UNITY_BIN} -projectPath ${WORK} -useHub -launchedByUloop -hubIPC`,
  `101 100 ${UNITY_BIN} -adb2 -batchMode -name AssetImportWorker0 -projectPath ${WORK}`,
  `200 1 ${UNITY_BIN} -projectPath ${WORK} -useHub`,
  `300 1 node ${WORK}/node_modules/vite/bin/vite.js --root ${WORK}`,
  "301 300 /usr/local/bin/esbuild --service=0.25.0 --ping",
  `400 1 /usr/bin/xcodebuild -project ${WORK}/App.xcodeproj -scheme App -destination platform=iOS Simulator`,
  "401 400 /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
  "500 1 node /other/project/node_modules/vite/bin/vite.js --root /other/project",
].join("\n");

describe("companionPids", () => {
  it("Unity・開発用サーバー・iOS シミュレーターの根と子を種類ごとに返す", () => {
    const groups = companionPids(PS, WORK);
    const byKind = new Map(groups.map((g) => [g.kind, g.pids.sort()]));
    expect(byKind.get("unity-editor")).toEqual([100, 101]);
    expect(byKind.get("dev-server")).toEqual([300, 301]);
    expect(byKind.get("ios-simulator")).toEqual([400, 401]);
  });

  it("人間の Unity と、ほかのフォルダの開発用サーバーは拾わない", () => {
    const all = companionPids(PS, WORK).flatMap((g) => g.pids);
    expect(all).not.toContain(200);
    expect(all).not.toContain(500);
  });
});

describe("closeCompanionProcesses", () => {
  it("種類ごとに TERM のスクリプトを流し、止めた分を返す", async () => {
    const scripts: string[] = [];
    const closed = await closeCompanionProcesses(async (s) => {
      scripts.push(s);
      return scripts.length === 1 ? PS : "";
    }, WORK);
    expect(closed.map((c) => c.kind).sort()).toEqual([
      "dev-server",
      "ios-simulator",
      "unity-editor",
    ]);
    expect(scripts).toHaveLength(4);
    for (const s of scripts.slice(1)) {
      expect(s).toContain("kill -TERM");
      expect(s.indexOf("kill -TERM")).toBeLessThan(s.indexOf("kill -KILL"));
    }
    const unityScript = scripts.find((s) => s.includes('pids="100 101"'));
    expect(unityScript).toContain("-lt 30");
  });

  it("種類の定義を足すだけで、検出と後片付けに効く", async () => {
    const kinds: CompanionKindDef[] = [];
    registerCompanionKind(
      {
        kind: "custom-server",
        graceSeconds: 3,
        roots: (procs, workdir) =>
          procs
            .filter((p) => p.command.includes(workdir) && p.command.includes("myserver"))
            .map((p) => p.pid),
      },
      kinds,
    );
    const ps = [`900 1 myserver --root ${WORK}`, "901 900 myserver-worker"].join("\n");
    expect(companionPids(ps, WORK, kinds)).toEqual([
      { kind: "custom-server", graceSeconds: 3, pids: [900, 901] },
    ]);
    const scripts: string[] = [];
    const closed = await closeCompanionProcesses(
      async (s) => {
        scripts.push(s);
        return scripts.length === 1 ? ps : "";
      },
      WORK,
      kinds,
    );
    expect(closed).toEqual([{ kind: "custom-server", pids: [900, 901] }]);
    expect(scripts[1]).toContain("-lt 3");
  });
});
