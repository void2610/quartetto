import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  type CompanionKindDef,
  closeCompanionProcesses,
  companionPids,
  registerCompanionKind,
} from "../src/companion-processes.js";
import { EXEC_TOOLS, runExecTool } from "../src/exec-tools.js";
import { createClaudeLocalAdapter } from "../src/executors/claude-local.js";
import { HubRequestError } from "../src/hub-client.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

const OLD_LEASE = "lse_1111111111111111";
const NEW_LEASE = "lse_2222222222222222";

/** lease を状態として持つ偽 Hub。claude-cloud のセッションへ送れるようにする */
function fakeHub(opts: { failSend?: boolean } = {}) {
  const leases = new Map<string, Record<string, unknown>>([
    [
      OLD_LEASE,
      {
        id: OLD_LEASE,
        agent_id: "ex1",
        host_id: "mac-a",
        project_id: "demo",
        task_id: "tsk_0000000000000001",
        external_ref: { session_id: "sess-1", workdir: "/tmp/demo", model: "opus" },
      },
    ],
  ]);
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const sent: Record<string, unknown>[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    if (method !== "GET") calls.push({ method, url, body });
    if (method === "POST" && url.endsWith("/v1/tasks"))
      return jsonResponse(201, { id: "tsk_0000000000000002", ...body });
    if (method === "POST" && url.endsWith("/v1/leases")) {
      const lease = {
        id: NEW_LEASE,
        agent_id: body.agent_id,
        project_id: body.project_id,
        task_id: body.task_id,
        external_ref: {},
      };
      leases.set(NEW_LEASE, lease);
      return jsonResponse(201, lease);
    }
    const leaseMatch = /\/v1\/leases\/([^/]+)(\/release)?$/.exec(url);
    if (leaseMatch) {
      const lease = leases.get(leaseMatch[1] ?? "");
      if (!lease) return jsonResponse(404, { error: { code: "not_found", message: url } });
      if (method === "PATCH") {
        lease.external_ref = {
          ...(lease.external_ref as Record<string, unknown>),
          ...(body.external_ref_patch as Record<string, unknown>),
        };
        return jsonResponse(200, lease);
      }
      if (method === "POST" && leaseMatch[2]) {
        lease.status = "released";
        lease.release_reason = body.reason;
        return jsonResponse(200, lease);
      }
      return jsonResponse(200, lease);
    }
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(url, {
          id: "ex1",
          kind: "claude-cloud",
          capabilities: [],
          config: { ...EXECUTOR_CONFIG["claude-cloud"], environment_id: "env-1" },
        }),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { ...PROJECT_CONFIG },
      });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, { id: "tsk_0000000000000002", title: "次のタスク" });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
    if (input.tool.endsWith("send_message")) {
      if (opts.failSend) throw new Error("セッションへ送れませんでした");
      sent.push(input);
    }
    return { result: [{ type: "text", text: JSON.stringify({ ccr: {} }) }] };
  };
  const caps = { fetch: askedByHuman(fetch), toolCall } as unknown as Caps;
  return { caps, calls, sent, leases };
}

describe("qt_exec_assign (worker-reuse)", () => {
  it("道具として登録されている", () => {
    const def = EXEC_TOOLS.find((d) => d.name === "qt_exec_assign");
    expect(def?.inputSchema.required).toContain("from_lease_id");
  });

  it("旧 lease を reassigned で返し、新しい lease に担当とセッションを引き継いで同じセッションへ指示書を送る", async () => {
    const { caps, calls, sent, leases } = fakeHub();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      task_id: "tsk_0000000000000002",
      goal: "次の目的",
      acceptance: ["次の条件"],
      branch: "work/next",
    })) as { lease?: { id?: string }; external_ref?: Record<string, unknown> };

    // 旧 lease の返却が、新しい lease の取得より先 (同じフォルダに Worker は1つ)
    const releaseAt = calls.findIndex(
      (c) => c.url.endsWith(`/v1/leases/${OLD_LEASE}/release`) && c.body.reason === "reassigned",
    );
    const createAt = calls.findIndex((c) => c.method === "POST" && c.url.endsWith("/v1/leases"));
    expect(releaseAt).toBeGreaterThanOrEqual(0);
    expect(createAt).toBeGreaterThan(releaseAt);
    expect(calls[createAt]?.body).toMatchObject({
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: "tsk_0000000000000002",
    });

    // 新しい lease に担当 (executor) とセッションと引き継ぎ元が残る
    expect(out.lease?.id).toBe(NEW_LEASE);
    expect(out.external_ref).toMatchObject({
      session_id: "sess-1",
      assigned_from_lease_id: OLD_LEASE,
      model: "opus",
      brief_branch: "work/next",
    });
    expect(leases.get(NEW_LEASE)?.external_ref).toMatchObject({ session_id: "sess-1" });

    // 同じセッションへ、新しい QT-LEASE / QT-TASK の指示書が送られる
    expect(sent).toHaveLength(1);
    expect(sent[0]?.session_id).toBe("sess-1");
    expect(String(sent[0]?.message)).toContain(`QT-LEASE: ${NEW_LEASE}`);
    expect(String(sent[0]?.message)).toContain("QT-TASK: tsk_0000000000000002");
    expect(String(sent[0]?.message)).toContain("QT-BRANCH: work/next");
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

  it("セッションへ送れなければ、新しい lease を assign_failed で返却する", async () => {
    const { caps, calls } = fakeHub({ failSend: true });
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_assign", {
      from_lease_id: OLD_LEASE,
      task_id: "tsk_0000000000000002",
      goal: "目的",
      acceptance: ["条件"],
    })) as { error?: string };
    expect(out.error).toContain("セッションへ送れませんでした");
    const release = calls.find((c) => c.url.endsWith(`/v1/leases/${NEW_LEASE}/release`));
    expect(String(release?.body.reason)).toMatch(/^assign_failed: /);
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
        host_label: "io.quartetto.qt-host-lse_1111111111111111",
      },
    },
    executor: {
      id: "mac-b",
      kind: "claude-local",
      capabilities: [],
      config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac-b" },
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
