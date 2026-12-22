import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { workDirShell } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { WORKLOAD_BUDGET_STEP } from "../src/lifecycle-steps.js";
import { closeMuseUnity } from "../src/muse-unity.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const lease: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    agent_id: "muse",
    task_id: "tsk_0123456789abcdef",
    external_ref: null,
  },
  worker: {
    id: "muse",
    kind: "muse",
    capabilities: ["agent:muse"],
    config: { ...AGENT_CONFIG.muse, ssh_host: "ssh://user@win-a:2222" },
  },
  project: { id: "demo", repo: "sample-team/demo", config: { ...PROJECT_CONFIG } },
  task: { id: "tsk_0123456789abcdef", title: "タスク" },
};

describe("closeMuseUnity", () => {
  it("qt-muse のホストが Mac でなければ、Unity を探さず何もしない", async () => {
    const scripts: string[] = [];
    const caps = {
      fetch: async () => ({ ok: true, status: 200, text: JSON.stringify({ items: [] }) }),
      processRun: async (argv: string[]) => {
        const script = argv.at(-1) ?? "";
        scripts.push(script);
        return { exitCode: 0, stdout: script === "uname -s" ? "Linux\n" : "", stderr: "" };
      },
    } as unknown as Caps;
    expect(await closeMuseUnity(caps, lease, { hubUrl: "https://hub.example" })).toBeNull();
    expect(scripts).toEqual(["uname -s"]);
  });
});

function assignedMuse(): LeaseWithContext {
  return {
    ...lease,
    lease: {
      ...lease.lease,
      host_id: "work",
      external_ref: { runner_request_id: "req", task_url: "https://muse.ai/thread/abc" },
    },
    host: {
      id: "work",
      config: { ssh_host: "work", platform: "darwin", repo_root: "~/Code" },
      access_policy: "project",
    },
    controlHost: {
      id: "browser",
      config: { ssh_host: "browser", platform: "darwin", repo_root: "~/Other" },
    },
    agent: { id: "muse", kind: "muse", config: { control_host: "browser" } },
    project: {
      ...lease.project,
      config: { repo_paths: { work: "~/Code/Game", browser: "~/Other/Old" } },
    },
  };
}

it("別の台でブラウザを操作しても Unity のメモリは作業先の台で判定する", async () => {
  const ctx = assignedMuse();
  const scripts: string[][] = [];
  const caps = {
    selfHost: async () => ({ relayHost: "work", hostname: "work" }),
    processRun: async (argv: string[]) => {
      scripts.push(argv);
      return {
        exitCode: 0,
        stderr: "",
        stdout: [
          "QT_MEM=17179869184",
          "QT_UNITY_PROJECT=1",
          "QT_PS",
          ...[1, 2, 3, 4].map(
            (pid) =>
              `${pid} 2345678 /Applications/Unity.app/Contents/MacOS/Unity -projectPath /tmp/p${pid} -launchedByUloop`,
          ),
        ].join("\n"),
      };
    },
  } as unknown as Caps;
  expect(WORKLOAD_BUDGET_STEP.appliesTo(ctx, "prepare")).toBe(true);
  expect(workDirShell(ctx)).toBe("$HOME/Code/Game");
  await expect(WORKLOAD_BUDGET_STEP.prepare?.(caps, ctx, {})).resolves.toMatchObject({
    refusal: { code: "unity_slots_full" },
  });
  expect(scripts).toHaveLength(1);
  expect(scripts[0]?.[0]).toBe("/bin/sh");
  expect(scripts[0]?.at(-1)).toContain("$HOME/Code/Game/ProjectSettings/ProjectVersion.txt");
  expect(scripts[0]?.at(-1)).not.toContain("Other/Old");
  ctx.lease.host_id = null;
  expect(WORKLOAD_BUDGET_STEP.appliesTo(ctx, "prepare")).toBe(false);
});

/** 作業先の Mac。Unity を閉じる指示を受けた pid を控える */
function macWith(unity: string[], front: string[] = []) {
  const killed: string[] = [];
  const caps = {
    selfHost: async () => ({ relayHost: "work", hostname: "work" }),
    fetch: async () => ({ ok: true, status: 200, text: JSON.stringify({ items: [] }) }),
    processRun: async (argv: string[]) => {
      const script = argv.at(-1) ?? "";
      const pids = /^pids="([^"]*)"/.exec(script)?.[1];
      if (pids) killed.push(pids);
      const stdout = script.includes("uname -s")
        ? "Darwin\n"
        : script.includes("printenv HOME")
          ? "/Users/me\n"
          : script.includes("QT_IDLE")
            ? front.join("\n")
            : unity.join("\n");
      return { exitCode: 0, stderr: "", stdout };
    },
  } as unknown as Caps;
  return { caps, killed };
}
const unity = (pid: number, project: string) =>
  `${pid} 1 /Applications/Unity.app/Contents/MacOS/Unity -projectPath ${project} -launchedByUloop`;
const hub = { hubUrl: "https://hub.example" };

it("ほかのプロジェクトの Unity が開いていても、この作業で開いた Unity だけを閉じる", async () => {
  const ctx = assignedMuse();
  ctx.lease.external_ref = { ...ctx.lease.external_ref, unity_open_before: [10] };
  const { caps, killed } = macWith([
    unity(10, "/Users/me/Code/Other"),
    unity(20, "/Users/me/Code/Game"),
    "21 20 UnityShaderCompiler",
    unity(30, "/Users/me/Code/Another"),
  ]);
  expect(await closeMuseUnity(caps, ctx, hub)).toBe("閉じた: work の Unity (pid 20, 21)");
  expect(killed).toEqual(["20 21"]);
});

it("始める前から開いていた Unity と、人間が操作している Unity は閉じない", async () => {
  const ctx = assignedMuse();
  const ref = ctx.lease.external_ref;
  const game = [unity(20, "/Users/me/Code/Game")];
  ctx.lease.external_ref = { ...ref, unity_open_before: [20] };
  const kept = macWith(game);
  expect(await closeMuseUnity(kept.caps, ctx, hub)).toBeNull();
  ctx.lease.external_ref = { ...ref, unity_open_before: [] };
  const used = macWith(game, ["QT_IDLE=5", 'QT_FRONT="pid"=20']);
  expect(await closeMuseUnity(used.caps, ctx, hub)).toContain("人間が操作している");
  expect([...kept.killed, ...used.killed]).toEqual([]);
  // 開いた直後に前面へ出たまま、人が触っていない Unity は閉じる
  const idle = macWith(game, ["QT_IDLE=600", 'QT_FRONT="pid"=20']);
  expect(await closeMuseUnity(idle.caps, ctx, hub)).toContain("閉じた");
});

it("作業先や、始める前の記録が無ければ閉じない", async () => {
  const ctx = assignedMuse();
  const ref = ctx.lease.external_ref;
  expect(await closeMuseUnity({} as Caps, ctx, hub)).toContain("記録が無い");
  ctx.lease.host_id = null;
  ctx.lease.external_ref = { ...ref, unity_open_before: [] };
  expect(await closeMuseUnity({} as Caps, ctx, hub)).toBeNull();
});
