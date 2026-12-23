import type { WORKER_PROFILES } from "@quartetto/core/pure/agent-catalog";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it } from "vitest";
import { WORK_FOLDER_STEP, workFolderBrief } from "../src/lifecycle-steps.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const lease = (kind: keyof typeof WORKER_PROFILES, hostId: string | null): LeaseWithContext => {
  const config = { ssh_host: "desk", platform: "darwin", repo_root: "~/Documents/GitHub" };
  return {
    lease: { id: "lse_1", task_id: "tsk_1", host_id: hostId, external_ref: {} },
    worker: { id: "w", kind, capabilities: [], config: { ...AGENT_CONFIG[kind], ...config } },
    agent: { id: "w", kind, config: {} },
    host: hostId ? { id: hostId, start: "relay", access_policy: null, config } : null,
    project: { id: "game", repo: "example/game", config: PROJECT_CONFIG },
  } as unknown as LeaseWithContext;
};

it("どの Worker にも、既存のクローンの場所と、複製を作らないことを伝える", () => {
  for (const kind of ["claude-cli", "codex", "antigravity", "muse"] as const) {
    const ctx = lease(kind, "desk");
    expect(WORK_FOLDER_STEP.appliesTo(ctx, "prepare")).toBe(true);
    const brief = workFolderBrief(ctx);
    expect(brief).toContain("desk での作業は、既存のクローン `~/Documents/GitHub/game` で行う");
    expect(brief).toContain("別のクローン・ワークツリー・フォルダのコピーを作らない");
  }
});

it("Runner が起動前に調べない Muse には、ほかの作業の変更があれば返すことも伝える", () => {
  expect(workFolderBrief(lease("muse", "desk"))).toContain("何も変えずに needs_input で返す");
  expect(workFolderBrief(lease("codex", "desk"))).not.toContain("needs_input");
  // マシンを使わない Muse の作業には、マシンのフォルダを案内しない
  expect(WORK_FOLDER_STEP.appliesTo(lease("muse", null), "prepare")).toBe(false);
});
