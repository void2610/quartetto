import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { linkReportedArtifacts } from "../src/exec-tools.js";
import { LIFECYCLE_STEPS, PROGRESS_ARTIFACT_BRIEF } from "../src/lifecycle-steps.js";
import { runBrief } from "../src/lifecycle.js";

const HUB = "https://hub.example";
const ART = "https://claude.ai/artifact/abc";

function lease(kind: string): LeaseWithContext {
  return {
    lease: {
      id: "lse_0123456789abcdef",
      agent_id: "win-a",
      task_id: "tsk_0123456789abcdef",
      external_ref: {},
    },
    worker: {
      id: "win-a",
      kind,
      capabilities: kind.startsWith("claude") ? ["out:artifact"] : [],
      config: {},
    },
    project: { id: "demo", repo: null, config: {} },
  } as unknown as LeaseWithContext;
}

/** GET /v1/artifacts は linked を返し、PUT の本文を控える Caps */
function fakeCaps(
  linked: { kind: string; ref: string }[],
  puts: unknown[],
  gets: string[] = [],
): Caps {
  return {
    fetch: async (url: string, init: { method: string; body?: string }) => {
      if (init.method === "GET") {
        gets.push(String(url));
        return { ok: true, status: 200, text: JSON.stringify({ items: linked }) };
      }
      puts.push(JSON.parse(init.body ?? "{}"));
      return { ok: true, status: 200, text: "{}" };
    },
    processRun: async () => ({
      stdout: JSON.stringify({ id: "med_00000000000000aa" }),
      stderr: "",
      exitCode: 0,
    }),
  } as unknown as Caps;
}

describe("途中経過の画や動きを Console のタスクから見られるようにする", () => {
  it("Claude の Worker の指示書にだけ、撮るたびに Artifact に載せて報告に書く節を足す", async () => {
    const caps = {} as Caps;
    expect((await runBrief(LIFECYCLE_STEPS, caps, lease("claude-local"))).brief).toContain(
      PROGRESS_ARTIFACT_BRIEF,
    );
    expect((await runBrief(LIFECYCLE_STEPS, caps, lease("claude-cloud"))).brief).not.toContain(
      PROGRESS_ARTIFACT_BRIEF,
    );
    expect((await runBrief(LIFECYCLE_STEPS, caps, lease("muse"))).brief).not.toContain(
      PROGRESS_ARTIFACT_BRIEF,
    );
    expect(PROGRESS_ARTIFACT_BRIEF).toContain('"kind": "doc"');
  });

  it("報告の成果物のうち、まだ結んでいない https の URL だけをタスクと lease に結ぶ", async () => {
    const puts: unknown[] = [];
    const gets: string[] = [];
    await linkReportedArtifacts(
      fakeCaps([{ kind: "doc", ref: "https://claude.ai/artifact/old" }], puts, gets),
      HUB,
      lease("claude-local"),
      {
        state: "finished",
        report: {
          artifacts: [
            { kind: "doc", ref: ART },
            { kind: "doc", ref: "https://claude.ai/artifact/old" },
            { kind: "pr", ref: "https://github.com/o/r/pull/1" },
            { kind: "file", ref: "C:\\Users\\me\\video.mp4" },
            { kind: "url", ref: "https://app.diversion.dev" },
          ],
        },
      },
    );
    expect(puts).toEqual([
      { kind: "doc", ref: ART, task_id: "tsk_0123456789abcdef", lease_id: "lse_0123456789abcdef" },
    ]);
    expect(gets[0]).toContain("task_id=tsk_0123456789abcdef");
  });

  it("画像だけの報告でもエージェントから取って Hub の media の URL に差し替える", async () => {
    const puts: unknown[] = [];
    await linkReportedArtifacts(fakeCaps([], puts), HUB, lease("muse"), {
      state: "finished",
      report: { artifacts: [{ kind: "image", ref: "C:\\P\\Saved\\before_after.jpg" }] },
    });
    expect(puts).toEqual([
      expect.objectContaining({
        kind: "image",
        ref: `${HUB}/v1/media/med_00000000000000aa`,
        task_id: "tsk_0123456789abcdef",
      }),
    ]);
  });

  it("報告が無いか、URL の成果物が無ければ Hub を読まない", async () => {
    const puts: unknown[] = [];
    const gets: string[] = [];
    const caps = fakeCaps([], puts, gets);
    await linkReportedArtifacts(caps, HUB, lease("claude-local"), { state: "working" });
    await linkReportedArtifacts(caps, HUB, lease("claude-local"), {
      state: "finished",
      report: { artifacts: [{ kind: "file", ref: "/tmp/a.png" }] },
    });
    expect(gets).toEqual([]);
    expect(puts).toEqual([]);
  });
});

describe("コミットの成果物の面判定", () => {
  const SHA = "a".repeat(40);
  const REF = `https://github.com/sample-team/quartetto/commit/${SHA}`;

  function gitCaps(
    linked: { kind: string; ref: string; data?: Record<string, unknown> }[],
    puts: unknown[],
  ): Caps {
    return {
      fetch: async (_url: string, init: { method: string; body?: string }) => {
        if (init.method === "GET") {
          return { ok: true, status: 200, text: JSON.stringify({ items: linked }) };
        }
        puts.push(JSON.parse(init.body ?? "{}"));
        return { ok: true, status: 200, text: "{}" };
      },
      processRun: async (argv: string[]) => {
        if (argv.includes("rev-parse")) return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
        if (argv.includes("diff-tree"))
          return { exitCode: 0, stdout: "apps/console/src/ui.tsx\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      sessionRoot: () => "/repo",
    } as unknown as Caps;
  }

  it("面の判定の無い既存のコミットは、判定を付けて上書き登録する", async () => {
    const puts: unknown[] = [];
    await linkReportedArtifacts(gitCaps([{ kind: "commit", ref: REF }], puts), HUB, lease("muse"), {
      state: "finished",
      report: { artifacts: [{ kind: "commit", ref: REF }] },
    });
    expect(puts).toEqual([
      {
        kind: "commit",
        ref: REF,
        task_id: "tsk_0123456789abcdef",
        lease_id: "lse_0123456789abcdef",
        data: { deploy: { sha: SHA, surfaces: ["console"] } },
      },
    ]);
  });

  it("判定のある既存のコミットは登録し直さない", async () => {
    const puts: unknown[] = [];
    await linkReportedArtifacts(
      gitCaps(
        [{ kind: "commit", ref: REF, data: { deploy: { sha: SHA, surfaces: ["console"] } } }],
        puts,
      ),
      HUB,
      lease("muse"),
      { state: "finished", report: { artifacts: [{ kind: "commit", ref: REF }] } },
    );
    expect(puts).toEqual([]);
  });
});
