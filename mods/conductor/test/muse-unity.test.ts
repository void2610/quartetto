import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { closeMuseUnity } from "../src/muse-unity.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const lease: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    executor_id: "muse",
    task_id: "tsk_0123456789abcdef",
    external_ref: null,
  },
  executor: {
    id: "muse",
    kind: "muse",
    capabilities: ["agent:muse"],
    config: { ...EXECUTOR_CONFIG.muse, ssh_host: "ssh://user@win-a:2222" },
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
