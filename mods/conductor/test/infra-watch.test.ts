import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { CI_BUSY_MS, CI_QUEUED_MS, stuckWorkflowRunsOfProjects } from "../src/infra-watch.js";

const now = Date.parse("2026-12-11T06:50:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();

function capsWith(runs: Record<string, unknown[]>) {
  const asked: string[] = [];
  const caps = {
    fetch: async () => ({
      ok: true,
      status: 200,
      text: JSON.stringify({ items: [{ repo: "o/game", status: "active" }] }),
    }),
    processRun: async (argv: string[]) => {
      const path = argv[2] ?? "";
      asked.push(path);
      const status = /status=([a-z_]+)/.exec(path)?.[1] ?? "";
      return {
        exitCode: 0,
        stdout: JSON.stringify({ workflow_runs: runs[status] ?? [] }),
        stderr: "",
      };
    },
  } as unknown as Caps;
  return { caps, asked };
}

const queued = (id: number, branch: string, since: number) => ({
  id,
  name: "Test",
  head_branch: branch,
  status: "queued",
  created_at: ago(since),
});

describe("stuckWorkflowRunsOfProjects", () => {
  it("同じリポジトリで少し前に走り出した run があれば、待ちを順番待ちとみなして起こさない", async () => {
    const { caps } = capsWith({
      queued: [queued(2, "feat/a", CI_QUEUED_MS + 60_000)],
      in_progress: [
        {
          id: 1,
          status: "in_progress",
          created_at: ago(50 * 60_000),
          run_started_at: ago(30 * 60_000),
        },
      ],
    });
    expect(await stuckWorkflowRunsOfProjects(caps, "https://hub", new Set(), now)).toEqual([]);
  });

  it("走っている run が CI_BUSY_MS より前から走り続けていれば、待ちを出す", async () => {
    const { caps } = capsWith({
      queued: [queued(2, "feat/a", CI_QUEUED_MS + 60_000)],
      in_progress: [
        {
          id: 1,
          status: "in_progress",
          created_at: ago(CI_BUSY_MS + 60_000),
          run_started_at: ago(CI_BUSY_MS + 60_000),
        },
      ],
    });
    const out = await stuckWorkflowRunsOfProjects(caps, "https://hub", new Set(), now);
    expect(out.map((r) => r.id)).toEqual([2]);
  });

  it("順番待ちでも、同じブランチの古い重複は取り消しの候補として出す", async () => {
    const { caps } = capsWith({
      queued: [
        queued(2, "feat/a", CI_QUEUED_MS + 120_000),
        queued(3, "feat/a", CI_QUEUED_MS + 60_000),
      ],
      in_progress: [{ id: 1, status: "in_progress", created_at: ago(10 * 60_000) }],
    });
    const out = await stuckWorkflowRunsOfProjects(caps, "https://hub", new Set(), now);
    expect(out.map((r) => [r.id, Boolean(r.cancelReason)])).toEqual([[2, true]]);
  });

  it("待ちが無ければ走っている run を問わない", async () => {
    const { caps, asked } = capsWith({ queued: [] });
    expect(await stuckWorkflowRunsOfProjects(caps, "https://hub", new Set(), now)).toEqual([]);
    expect(asked.some((p) => p.includes("in_progress"))).toBe(false);
  });
});
