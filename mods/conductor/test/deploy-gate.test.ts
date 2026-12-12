import { describe, expect, it } from "vitest";
import type { ProcessRun } from "../src/caps.js";
import { artifactDataWithDeploy, classifyCommit } from "../src/deploy-gate.js";

const SHA = "a".repeat(40);
const REF = `https://github.com/sample-team/quartetto/commit/${SHA}`;

/** git の応答を差し替える。diff のパスと、sha が手元にあるかどうかを決める */
function fakeGit(paths: string[], opts: { known?: boolean; fetchFixes?: boolean } = {}) {
  const calls: (readonly string[])[] = [];
  let fetched = false;
  const run = (async (argv: readonly string[]) => {
    calls.push(argv);
    if (argv.includes("fetch")) {
      fetched = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("rev-parse")) {
      const known = opts.known ?? true;
      if (!known && !(opts.fetchFixes && fetched)) {
        return { exitCode: 128, stdout: "", stderr: "unknown revision" };
      }
      return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
    }
    if (argv.includes("diff-tree")) {
      return { exitCode: 0, stdout: `${paths.join("\n")}\n`, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }) as unknown as ProcessRun;
  return { run, calls };
}

describe("コミットの面判定", () => {
  it("変えたパスから面を決める", async () => {
    expect(await classifyCommit(fakeGit(["apps/console/src/ui.tsx"]).run, "/repo", REF)).toEqual({
      sha: SHA,
      surfaces: ["console"],
    });
    expect(
      await classifyCommit(
        fakeGit(["apps/hub/src/app.ts", "packages/core/src/pure/deploy.ts"]).run,
        "/repo",
        REF,
      ),
    ).toEqual({ sha: SHA, surfaces: ["hub", "console"] });
    expect(
      await classifyCommit(
        fakeGit(["docs/design/task-state.md", "mods/conductor/src/wake.ts"]).run,
        "/repo",
        REF,
      ),
    ).toEqual({ sha: SHA, surfaces: [] });
  });

  it("ほかのリポジトリのコミットと、コミットでない ref は対象外", async () => {
    const { run, calls } = fakeGit(["apps/console/src/ui.tsx"]);
    expect(
      await classifyCommit(run, "/repo", `https://github.com/other/repo/commit/${SHA}`),
    ).toBeNull();
    expect(await classifyCommit(run, "/repo", "https://example.com/report")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("手元に無い sha は origin/main を取ってから判定し、それでも読めなければ判定なしにする", async () => {
    const fixed = fakeGit(["apps/hub/src/app.ts"], { known: false, fetchFixes: true });
    expect(await classifyCommit(fixed.run, "/repo", REF)).toEqual({
      sha: SHA,
      surfaces: ["hub"],
    });
    expect(fixed.calls.some((argv) => argv.includes("fetch"))).toBe(true);

    const unknown = fakeGit([], { known: false });
    expect(await classifyCommit(unknown.run, "/repo", REF)).toEqual({
      sha: SHA,
      surfaces: null,
    });
  });

  it("作業コピーが無ければ判定なしにする。短い sha は完全な sha にそろえる", async () => {
    expect(await classifyCommit(fakeGit([]).run, null, REF)).toEqual({
      sha: SHA,
      surfaces: null,
    });
    const short = fakeGit(["apps/console/src/ui.tsx"]);
    expect(
      await classifyCommit(
        short.run,
        "/repo",
        "https://github.com/sample-team/quartetto/commit/aaaaaaa",
      ),
    ).toEqual({ sha: SHA, surfaces: ["console"] });
  });

  it("artifactDataWithDeploy はコミットにだけ判定を付け、渡された data は残す", async () => {
    const { run } = fakeGit(["apps/console/src/ui.tsx"]);
    expect(await artifactDataWithDeploy(run, "/repo", "commit", REF, { note: "x" })).toEqual({
      note: "x",
      deploy: { sha: SHA, surfaces: ["console"] },
    });
    expect(await artifactDataWithDeploy(run, "/repo", "url", REF)).toEqual({
      deploy: { sha: SHA, surfaces: ["console"] },
    });
    expect(
      await artifactDataWithDeploy(run, "/repo", "doc", "https://example.com/r"),
    ).toBeUndefined();
    expect(
      await artifactDataWithDeploy(run, "/repo", "commit", `https://github.com/o/r/commit/${SHA}`),
    ).toBeUndefined();
  });
});
