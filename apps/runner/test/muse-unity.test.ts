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

it("作業先がない場合や以前から Unity が開いていた場合は閉じない", async () => {
  const ctx = assignedMuse();
  const ref = ctx.lease.external_ref;
  const caps = {} as Caps;
  for (const before of [undefined, false]) {
    ctx.lease.external_ref = { ...ref, muse_unity_clear: before };
    expect(await closeMuseUnity(caps, ctx, { hubUrl: "https://hub.example" })).toBeNull();
  }
  ctx.lease.host_id = null;
  ctx.lease.external_ref = { ...ref, muse_unity_clear: true };
  expect(await closeMuseUnity(caps, ctx, { hubUrl: "https://hub.example" })).toBeNull();
});
