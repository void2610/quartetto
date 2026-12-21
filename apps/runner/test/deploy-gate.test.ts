import { describe, expect, it } from "vitest";
import type { Caps, ProcessRun } from "../src/caps.js";
import {
  artifactDataWithDeploy,
  classifyCommit,
  deployWaitingText,
  supersedeReplacedCommits,
  syncDeployments,
} from "../src/deploy-gate.js";

const SHA = "a".repeat(40);
const REF = `https://github.com/sample-team/quartetto/commit/${SHA}`;

/** git の応答を差し替える。diff のパスと、sha が手元にあるかどうかを決める */
function fakeGit(
  paths: string[],
  opts: { known?: boolean; fetchFixes?: boolean; ancestor?: boolean } = {},
) {
  const calls: (readonly string[])[] = [];
  let fetched = false;
  const run = (async (argv: readonly string[]) => {
    calls.push(argv);
    if (argv.includes("merge-base")) {
      return { exitCode: opts.ancestor ? 0 : 1, stdout: "", stderr: "" };
    }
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
        fakeGit(["docs/design/task-state.md", "apps/runner/src/worker-start.ts"]).run,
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

  it("artifactDataWithDeploy は記録の祖先の面を satisfied に書き、新しい sha には書かない", async () => {
    const deployedSha = "f".repeat(40);
    const hub = {
      fetch: async () => ({
        ok: true,
        status: 200,
        text: JSON.stringify({
          deployed: { console: { sha: deployedSha, at: "2026-12-13T00:00:00.000Z" } },
          waiting: [],
        }),
      }),
      url: "https://hub.example",
    };
    // 記録の祖先なら、その面は済みとして書く
    const ancestor = fakeGit(["apps/console/src/ui.tsx"], { ancestor: true });
    expect(
      await artifactDataWithDeploy(ancestor.run, "/repo", "commit", REF, undefined, hub),
    ).toEqual({ deploy: { sha: SHA, surfaces: ["console"], satisfied: ["console"] } });
    expect(
      ancestor.calls.some((argv) => argv.includes("merge-base") && argv.includes("--is-ancestor")),
    ).toBe(true);
    // 記録より新しい sha (祖先でない) には書かない。待ちに入って同期で解ける
    const newer = fakeGit(["apps/console/src/ui.tsx"], { ancestor: false });
    expect(await artifactDataWithDeploy(newer.run, "/repo", "commit", REF, undefined, hub)).toEqual(
      { deploy: { sha: SHA, surfaces: ["console"] } },
    );
    // 記録と同じ sha は祖先判定なしで済みとして書く
    const sameHub = {
      ...hub,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: JSON.stringify({
          deployed: { console: { sha: SHA, at: "2026-12-13T00:00:00.000Z" } },
          waiting: [],
        }),
      }),
    };
    const same = fakeGit(["apps/console/src/ui.tsx"], { ancestor: false });
    expect(
      await artifactDataWithDeploy(same.run, "/repo", "commit", REF, undefined, sameHub),
    ).toEqual({ deploy: { sha: SHA, surfaces: ["console"], satisfied: ["console"] } });
  });
});

describe("載せ直しで置き換わったコミット", () => {
  it("祖先でない前のコミットだけ superseded にし、積み上げとほかの lease は残す", async () => {
    const leaseId = "lse_0123456789abcdef";
    const taskId = "tsk_0123456789abcdef";
    const newSha = "f".repeat(40);
    const stackedSha = "b".repeat(40);
    const replacedSha = "c".repeat(40);
    const otherLeaseSha = "d".repeat(40);
    const unknownSha = "e".repeat(40);
    const refOf = (sha: string) => `https://github.com/sample-team/quartetto/commit/${sha}`;
    const item = (sha: string, extra: Record<string, unknown> = {}) => ({
      kind: "commit",
      ref: refOf(sha),
      lease_id: leaseId,
      state: null,
      data: { deploy: { sha, surfaces: ["hub"] } },
      ...extra,
    });
    const puts: Record<string, unknown>[] = [];
    const hub = {
      fetch: async (_url: string, init: { method: string; body?: string }) => {
        if (init.method === "GET") {
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({
              items: [
                item(newSha),
                item(stackedSha),
                item(replacedSha),
                item(otherLeaseSha, { lease_id: "lse_fedcba9876543210" }),
                item(unknownSha),
                item("1".repeat(40), { state: "superseded" }),
              ],
            }),
          };
        }
        puts.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
        return { ok: true, status: 200, text: "{}" };
      },
      url: "https://hub.example",
    };
    const run = (async (argv: readonly string[]) => {
      if (argv.includes("merge-base")) {
        const sha = argv[argv.length - 2] ?? "";
        // 積み上げと新しいコミット自身は祖先、判定できないものは 128、ほかは祖先でない
        if (sha === stackedSha || sha === newSha) return { exitCode: 0, stdout: "", stderr: "" };
        if (sha === unknownSha) return { exitCode: 128, stdout: "", stderr: "unknown" };
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as unknown as ProcessRun;

    await supersedeReplacedCommits(run, "/repo", hub, leaseId, taskId, [refOf(newSha)]);

    expect(puts).toEqual([
      {
        kind: "commit",
        ref: refOf(replacedSha),
        task_id: taskId,
        lease_id: leaseId,
        state: "superseded",
      },
    ]);
  });
});

describe("デプロイの記録の同期", () => {
  const HEAD = "f".repeat(40);
  const OTHER = "b".repeat(40);

  function syncCaps(opts: {
    deployed: Record<string, { sha: string; at: string }>;
    waiting: unknown[];
    ancestors: Record<string, boolean>;
    paths?: string[];
    artifacts?: unknown[];
    unknownAncestors?: string[];
    putError?: boolean;
  }) {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const puts: Record<string, unknown>[] = [];
    let waiting = opts.waiting;
    const caps = {
      fetch: async (url: string, init: { method: string; body?: string }) => {
        if (init.method === "GET" && String(url).includes("/v1/artifacts")) {
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({ items: opts.artifacts ?? [] }),
          };
        }
        if (init.method === "GET") {
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({ deployed: opts.deployed, waiting }),
          };
        }
        const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        if (init.method === "PUT") {
          puts.push(body);
          if (opts.putError) {
            return {
              ok: false,
              status: 500,
              text: JSON.stringify({
                error: { code: "internal", message: "登録できませんでした" },
              }),
            };
          }
          waiting = [];
        } else {
          posts.push({ url: String(url), body });
          waiting = [];
        }
        return { ok: true, status: 200, text: "{}" };
      },
      processRun: async (argv: readonly string[]) => {
        if (argv.includes("merge-base")) {
          const sha = argv[argv.length - 2] ?? "";
          const target = argv[argv.length - 1] ?? "";
          if (opts.unknownAncestors?.includes(`${sha}..${target}`)) {
            return { exitCode: 128, stdout: "", stderr: "unknown revision" };
          }
          return {
            exitCode: opts.ancestors[`${sha}..${target}`] ? 0 : 1,
            stdout: "",
            stderr: "",
          };
        }
        if (argv.includes("rev-parse")) return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
        if (argv.includes("diff-tree"))
          return { exitCode: 0, stdout: `${(opts.paths ?? []).join("\n")}\n`, stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as Caps;
    return { caps, posts, puts };
  }

  const waitingTask = (surfaces: string[], extra: Record<string, unknown> = {}) => ({
    task_id: "tsk_0123456789abcdef",
    title: "優先の順を戻す",
    surfaces,
    commits: [{ sha: SHA, surfaces, ...extra }],
  });

  it("手元の記録が新しく、待ちコミットを含む面だけを Hub へ送る", async () => {
    const { caps, posts } = syncCaps({
      deployed: { console: { sha: OTHER, at: "2026-12-11T00:00:00.000Z" } },
      waiting: [waitingTask(["console"])],
      ancestors: { [`${SHA}..${HEAD}`]: true, [`${OTHER}..${HEAD}`]: true },
    });
    const waiting = await syncDeployments(caps, "https://hub.example", "/repo", {
      console: HEAD,
    });
    expect(posts).toEqual([
      {
        url: "https://hub.example/v1/deploys",
        body: { surface: "console", sha: HEAD, includes: [SHA] },
      },
    ]);
    expect(waiting).toEqual([]);
  });

  it("含まない待ちコミットは送らず、版が変わった面だけ記録する", async () => {
    const { caps, posts } = syncCaps({
      deployed: {},
      waiting: [waitingTask(["hub", "console"])],
      ancestors: {},
    });
    await syncDeployments(caps, "https://hub.example", "/repo", { console: HEAD });
    expect(posts).toEqual([
      {
        url: "https://hub.example/v1/deploys",
        body: { surface: "console", sha: HEAD, includes: [] },
      },
    ]);
  });

  it("Hub の記録のほうが新しければ、手元の古い版で上書きしない", async () => {
    const { caps, posts } = syncCaps({
      deployed: { console: { sha: HEAD, at: "2026-12-12T00:00:00.000Z" } },
      waiting: [waitingTask(["console"])],
      ancestors: { [`${OTHER}..${HEAD}`]: true, [`${SHA}..${HEAD}`]: true },
    });
    await syncDeployments(caps, "https://hub.example", "/repo", { console: OTHER });
    expect(posts).toEqual([
      {
        url: "https://hub.example/v1/deploys",
        body: { surface: "console", sha: HEAD, includes: [SHA] },
      },
    ]);
  });

  it("判定できなかったコミットは分類し直して成果物を上書きする", async () => {
    const { caps, puts } = syncCaps({
      deployed: {},
      waiting: [waitingTask(["hub", "console"], { unclassified: true })],
      ancestors: {},
      paths: ["docs/design/task-state.md"],
    });
    await syncDeployments(caps, "https://hub.example", "/repo", {});
    expect(puts).toEqual([
      {
        kind: "commit",
        ref: REF,
        task_id: "tsk_0123456789abcdef",
        data: { deploy: { sha: SHA, surfaces: [] } },
      },
    ]);
  });

  it("面が空になった待ちコミットも includes の候補に入れて記録を送り直す", async () => {
    // 面がすべて済んだのに status が待ちのままのタスク。sha が変わらなくても
    // POST して Hub に決め直させる (changed:false でも決め直す)
    const { caps, posts } = syncCaps({
      deployed: {
        hub: { sha: HEAD, at: "2026-12-13T00:00:00.000Z" },
        console: { sha: HEAD, at: "2026-12-13T00:00:00.000Z" },
      },
      waiting: [waitingTask([])],
      ancestors: { [`${SHA}..${HEAD}`]: true },
    });
    await syncDeployments(caps, "https://hub.example", "/repo", { hub: HEAD, console: HEAD });
    expect(posts).toEqual([
      {
        url: "https://hub.example/v1/deploys",
        body: { surface: "hub", sha: HEAD, includes: [SHA] },
      },
      {
        url: "https://hub.example/v1/deploys",
        body: { surface: "console", sha: HEAD, includes: [SHA] },
      },
    ]);
  });

  it("main に無い前のコミットは、後から登録された main 入りでデプロイ済みのコミットで superseded になり待ちから抜ける", async () => {
    const oldSha = "c".repeat(40);
    const mainSha = "a".repeat(40);
    const refOf = (sha: string) => `https://github.com/sample-team/quartetto/commit/${sha}`;
    const artifact = (sha: string, createdAt: string, leaseId: string) => ({
      kind: "commit",
      ref: refOf(sha),
      lease_id: leaseId,
      state: null,
      created_at: createdAt,
      data: { deploy: { sha, surfaces: ["hub"] } },
    });
    const { caps, puts } = syncCaps({
      deployed: { hub: { sha: HEAD, at: "2026-12-14T00:00:00.000Z" } },
      waiting: [
        {
          task_id: "tsk_0123456789abcdef",
          title: "整理役の設定",
          surfaces: ["hub"],
          commits: [
            { sha: oldSha, surfaces: ["hub"] },
            { sha: mainSha, surfaces: [] },
          ],
        },
      ],
      ancestors: {
        [`${mainSha}..origin/main`]: true,
        [`${mainSha}..${HEAD}`]: true,
      },
      artifacts: [
        artifact(mainSha, "2026-12-14T01:00:00.000Z", "lse_0123456789abcdef"),
        artifact(oldSha, "2026-12-14T00:00:00.000Z", "lse_fedcba9876543210"),
      ],
    });
    const failures: unknown[] = [];
    const waiting = await syncDeployments(
      caps,
      "https://hub.example",
      "/repo",
      { hub: HEAD },
      (f) => failures.push(f),
    );
    expect(puts).toEqual([
      {
        kind: "commit",
        ref: refOf(oldSha),
        task_id: "tsk_0123456789abcdef",
        lease_id: "lse_fedcba9876543210",
        state: "superseded",
      },
    ]);
    expect(waiting).toEqual([]);
    expect(failures).toEqual([]);
  });

  // 置き換わり前のコミットと、後から登録された main 入りコミットを持つ待ちタスク
  function replacedOnMainCaps(
    opts: { oldState?: string | null; unknownAncestors?: string[]; putError?: boolean } = {},
  ) {
    const oldSha = "c".repeat(40);
    const mainSha = "a".repeat(40);
    const refOf = (sha: string) => `https://github.com/sample-team/quartetto/commit/${sha}`;
    const artifact = (sha: string, createdAt: string, state: string | null = null) => ({
      kind: "commit",
      ref: refOf(sha),
      lease_id: "lse_0123456789abcdef",
      state,
      created_at: createdAt,
      data: { deploy: { sha, surfaces: ["hub"] } },
    });
    const { caps, puts } = syncCaps({
      deployed: { hub: { sha: HEAD, at: "2026-12-14T00:00:00.000Z" } },
      waiting: [
        {
          task_id: "tsk_0123456789abcdef",
          title: "整理役の設定",
          surfaces: ["hub"],
          commits: [
            ...(opts.oldState === "superseded" ? [] : [{ sha: oldSha, surfaces: ["hub"] }]),
            { sha: mainSha, surfaces: opts.oldState === "superseded" ? ["hub"] : [] },
          ],
        },
      ],
      ancestors: {
        [`${mainSha}..origin/main`]: true,
        [`${mainSha}..${HEAD}`]: true,
      },
      artifacts: [
        artifact(mainSha, "2026-12-14T01:00:00.000Z"),
        artifact(oldSha, "2026-12-14T00:00:00.000Z", opts.oldState ?? null),
      ],
      unknownAncestors: opts.unknownAncestors,
      putError: opts.putError,
    });
    return { caps, puts, oldSha, mainSha };
  }

  it("すでに superseded の前のコミットは触らない", async () => {
    const { caps, puts } = replacedOnMainCaps({ oldState: "superseded" });
    const failures: unknown[] = [];
    await syncDeployments(caps, "https://hub.example", "/repo", { hub: HEAD }, (f) =>
      failures.push(f),
    );
    expect(puts).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("前のコミットが main に含まれるか判定できないときは起こしに出し、superseded にしない", async () => {
    const oldSha = "c".repeat(40);
    const { caps, puts } = replacedOnMainCaps({
      unknownAncestors: [`${oldSha}..origin/main`],
    });
    const failures: { task_id: string; sha: string; reason: string }[] = [];
    await syncDeployments(caps, "https://hub.example", "/repo", { hub: HEAD }, (f) =>
      failures.push(f),
    );
    expect(puts).toEqual([]);
    expect(failures).toEqual([
      {
        task_id: "tsk_0123456789abcdef",
        sha: oldSha,
        reason: `コミット ${oldSha} が origin/main に含まれるか判定できませんでした`,
      },
    ]);
  });

  it("superseded の PUT が失敗したときは起こしに出す", async () => {
    const { caps, puts, oldSha } = replacedOnMainCaps({ putError: true });
    const failures: { task_id: string; sha: string; reason: string }[] = [];
    await syncDeployments(caps, "https://hub.example", "/repo", { hub: HEAD }, (f) =>
      failures.push(f),
    );
    expect(puts).toHaveLength(1);
    expect(failures).toEqual([
      {
        task_id: "tsk_0123456789abcdef",
        sha: oldSha,
        reason: "superseded の登録に失敗しました: 登録できませんでした",
      },
    ]);
  });

  it("前のコミットしかないタスクは、まだ main に入っていなくても superseded にしない", async () => {
    const oldSha = "c".repeat(40);
    const { caps, puts } = syncCaps({
      deployed: {},
      waiting: [
        {
          task_id: "tsk_0123456789abcdef",
          title: "整理役の設定",
          surfaces: ["hub"],
          commits: [{ sha: oldSha, surfaces: ["hub"] }],
        },
      ],
      ancestors: {},
      artifacts: [
        {
          kind: "commit",
          ref: `https://github.com/sample-team/quartetto/commit/${oldSha}`,
          lease_id: "lse_0123456789abcdef",
          state: null,
          created_at: "2026-12-14T00:00:00.000Z",
          data: { deploy: { sha: oldSha, surfaces: ["hub"] } },
        },
      ],
    });
    const waiting = await syncDeployments(caps, "https://hub.example", "/repo", {});
    expect(puts).toEqual([]);
    expect(waiting).toHaveLength(1);
  });

  it("main 入りのコミットが前のコミットより先に登録されていたら superseded にしない", async () => {
    const oldSha = "c".repeat(40);
    const mainSha = "a".repeat(40);
    const refOf = (sha: string) => `https://github.com/sample-team/quartetto/commit/${sha}`;
    const artifact = (sha: string, createdAt: string) => ({
      kind: "commit",
      ref: refOf(sha),
      lease_id: "lse_0123456789abcdef",
      state: null,
      created_at: createdAt,
      data: { deploy: { sha, surfaces: ["hub"] } },
    });
    const { caps, puts } = syncCaps({
      deployed: {},
      waiting: [
        {
          task_id: "tsk_0123456789abcdef",
          title: "整理役の設定",
          surfaces: ["hub"],
          commits: [
            { sha: oldSha, surfaces: ["hub"] },
            { sha: mainSha, surfaces: [] },
          ],
        },
      ],
      ancestors: { [`${mainSha}..origin/main`]: true },
      artifacts: [
        artifact(oldSha, "2026-12-14T01:00:00.000Z"),
        artifact(mainSha, "2026-12-14T00:00:00.000Z"),
      ],
    });
    await syncDeployments(caps, "https://hub.example", "/repo", {});
    expect(puts).toEqual([]);
  });

  it("待ちの1行は題と面で出す", () => {
    expect(
      deployWaitingText([
        {
          task_id: "tsk_1",
          title: "優先の順を戻す",
          surfaces: ["console"],
          commits: [],
        },
        { task_id: "tsk_2", title: "両面", surfaces: ["hub", "console"], commits: [] },
      ]),
    ).toBe("「優先の順を戻す」(Console)、「両面」(Hub・Console)");
  });
});
