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

interface FakeUnity {
  pid: number;
  project: string;
  /** ssh 越しに開いたか */
  remote?: boolean;
}
/** 作業先の Mac。Unity を閉じる指示を受けた pid を控える */
function macWith(unities: FakeUnity[], front: string[] = []) {
  const killed: string[] = [];
  const caps = {
    selfHost: async () => ({ relayHost: "work", hostname: "work" }),
    fetch: async () => ({ ok: true, status: 200, text: JSON.stringify({ items: [] }) }),
    processRun: async (argv: string[]) => {
      const script = argv.at(-1) ?? "";
      const pids = /^pids="([^"]*)"/.exec(script)?.[1];
      if (pids) killed.push(pids);
      const stdout = script.includes("uname -s")
        ? "Darwin"
        : script.includes("ps eww")
          ? unities
              .filter((u) => u.remote !== false && script.includes(` -p ${u.pid} `))
              .map(
                (u) => `${u.pid} https://github.com/sample-team/${u.project.split("/").at(-1)}.git`,
              )
              .join("\n")
          : script.includes("QT_IDLE")
            ? front.join("\n")
            : unities
                .flatMap((u) => [
                  `${u.pid} 1 /Applications/Unity.app/Contents/MacOS/Unity -projectPath ${u.project} -launchedByUloop`,
                  `${u.pid + 1} ${u.pid} UnityShaderCompiler`,
                ])
                .join("\n");
      return { exitCode: 0, stderr: "", stdout };
    },
  } as unknown as Caps;
  return { caps, killed };
}
const hub = { hubUrl: "https://hub.example" };
const withBefore = (before?: number[]) => {
  const ctx = assignedMuse();
  if (before) ctx.lease.external_ref = { ...ctx.lease.external_ref, unity_open_before: before };
  return ctx;
};

it("登録した作業フォルダと違う場所で開いた Unity も、同じリポジトリなら閉じる", async () => {
  const { caps, killed } = macWith([
    { pid: 10, project: "/Users/me/Documents/other" },
    { pid: 20, project: "/Users/me/Documents/demo" },
    { pid: 30, project: "/Users/me/Documents/another" },
  ]);
  expect(await closeMuseUnity(caps, withBefore([10]), hub)).toBe("閉じた: work の Unity (pid 20)");
  expect(killed).toEqual(["20 21"]);
});

it("始める前からの Unity、台の上で開かれた Unity、人間が操作している Unity は閉じない", async () => {
  const demo = { pid: 20, project: "/Users/me/Documents/demo" };
  const before = macWith([demo]);
  expect(await closeMuseUnity(before.caps, withBefore([20]), hub)).toBeNull();
  const local = macWith([{ ...demo, remote: false }]);
  expect(await closeMuseUnity(local.caps, withBefore([]), hub)).toBeNull();
  const used = macWith([demo], ["QT_IDLE=5", 'QT_FRONT="pid"=20']);
  expect(await closeMuseUnity(used.caps, withBefore([]), hub)).toContain("人間が操作している");
  expect([...before.killed, ...local.killed, ...used.killed]).toEqual([]);
  // 開いた直後に前面へ出たまま、人が触っていない Unity は閉じる
  const idle = macWith([demo], ["QT_IDLE=600", 'QT_FRONT="pid"=20']);
  expect(await closeMuseUnity(idle.caps, withBefore([]), hub)).toContain("閉じた");
});

it("作業先や、始める前の記録が無ければ閉じない", async () => {
  expect(await closeMuseUnity({} as Caps, withBefore(), hub)).toContain("記録が無い");
  const ctx = withBefore([]);
  ctx.lease.host_id = null;
  expect(await closeMuseUnity({} as Caps, ctx, hub)).toBeNull();
});
