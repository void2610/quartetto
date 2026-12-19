import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations, queryPlan, recordReads } from "./read-cost.js";

// デプロイ待ちと本番のデプロイの記録 (docs/design/task-state.md 2.3)
const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
let db: D1Database;
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

async function req(path: string, init: RequestInit = {}): Promise<{ status: number; body: Body }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const put = (path: string, body: unknown) =>
  req(path, { method: "PUT", body: JSON.stringify(body) });

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const HEAD = "f".repeat(40);

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "deployments-test" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = { DB: db, HUB_TOKEN: TOKEN } as Env;
  await put("/v1/projects/demo", projectBody("demo", null));
  await put("/v1/hosts/local-runner", {
    name: "Local runner",
    start: "relay",
    max_concurrency: null,
    one_lease_per_project: false,
    access_policy: null,
    config: { ssh_host: "local-runner", platform: "linux", repo_root: "~/src" },
    enabled: true,
    sort_order: 10,
  });
  await db
    .prepare("UPDATE hosts SET labels = ? WHERE id = 'local-runner'")
    .bind(JSON.stringify(["os:linux", "tool:claude", "reach:ssh"]))
    .run();
  await put("/v1/agents/claude", {
    kind: "claude",
    name: "Claude",
    pool_id: null,
    needs: ["tool:claude"],
    abilities: ["coding"],
    max_concurrency: null,
    config: {},
    enabled: true,
    sort_order: 10,
  });
});

afterAll(async () => {
  await mf.dispose();
});

async function makeTask(title: string): Promise<string> {
  const asked = await post("/v1/console/messages", { source: "chat", text: title });
  const res = await post("/v1/tasks", {
    title,
    project_id: "demo",
    data: { human_message_id: asked.body.id },
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function commitArtifact(
  taskId: string,
  sha: string,
  surfaces: string[] | null | undefined,
  satisfied?: string[],
): Promise<void> {
  const res = await put("/v1/artifacts", {
    kind: "commit",
    ref: `https://github.com/sample-team/quartetto/commit/${sha}`,
    task_id: taskId,
    ...(surfaces === undefined
      ? {}
      : { data: { deploy: { sha, surfaces, ...(satisfied ? { satisfied } : {}) } } }),
  });
  expect(res.status).toBe(200);
}

async function statusOf(taskId: string): Promise<string> {
  return (await req(`/v1/tasks/${taskId}`)).body.status;
}

/** lease を取って済みの報告まで進め、その後の状態を返す */
async function finishedTaskStatus(id: string): Promise<string> {
  const lease = await post("/v1/leases", {
    project_id: "demo",
    task_id: id,
    agent_id: "claude",
    host_id: "local-runner",
  });
  expect(lease.status).toBe(201);
  const res = await post("/v1/events", {
    type: "worker.status",
    task_id: id,
    lease_id: lease.body.id,
    payload: { state: "finished", report_status: "done" },
  });
  expect(res.status).toBe(201);
  return statusOf(id);
}

describe("デプロイ待ちとデプロイの記録", () => {
  it("面を変えたコミットを持つタスクは完了にせず、記録が含んだら完了にする", async () => {
    const id = await makeTask("優先の順を戻す");
    await commitArtifact(id, SHA_A, ["console"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");

    const before = await req("/v1/deploys");
    expect(before.body.deployed).toEqual({});
    expect(before.body.waiting).toEqual([
      {
        task_id: id,
        title: "優先の順を戻す",
        surfaces: ["console"],
        commits: [{ sha: SHA_A, surfaces: ["console"] }],
      },
    ]);

    // 別のコミットを含む記録では解けない
    await post("/v1/deploys", { surface: "console", sha: HEAD, includes: [SHA_B] });
    expect(await statusOf(id)).toBe("deploy_waiting");

    const recorded = await post("/v1/deploys", {
      surface: "console",
      sha: HEAD,
      includes: [SHA_A],
    });
    expect(recorded.body.changed).toBe(true);
    expect(recorded.body.waiting).toEqual([]);
    expect(await statusOf(id)).toBe("done");

    const after = await req("/v1/deploys");
    expect(after.body.deployed.console.sha).toBe(HEAD);
    expect(after.body.waiting).toEqual([]);
  });

  it("片面だけ出しても残りの面で待ち続け、同じ記録の再送では出来事を足さない", async () => {
    const id = await makeTask("両面の変更");
    await commitArtifact(id, SHA_B, ["hub", "console"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");

    await post("/v1/deploys", { surface: "console", sha: HEAD, includes: [SHA_B] });
    expect(await statusOf(id)).toBe("deploy_waiting");
    const waiting = (await req("/v1/deploys")).body.waiting;
    expect(waiting).toHaveLength(1);
    expect(waiting[0].surfaces).toEqual(["hub"]);
    expect(waiting[0].commits).toEqual([{ sha: SHA_B, surfaces: ["hub"] }]);

    const again = await post("/v1/deploys", { surface: "console", sha: HEAD, includes: [SHA_B] });
    expect(again.body.changed).toBe(false);
    const events = await db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'deploy.recorded'")
      .first<{ n: number }>();
    // 前のテストの2件と、このテストの1件。再送では増えない
    expect(events?.n).toBe(3);

    await post("/v1/deploys", { surface: "hub", sha: HEAD, includes: [SHA_B] });
    expect(await statusOf(id)).toBe("done");
  });

  it("分類の無いコミットと面の無いコミットは今までどおり完了にし、遡らない", async () => {
    const plain = await makeTask("分類なし");
    await commitArtifact(plain, "c".repeat(40), undefined);
    expect(await finishedTaskStatus(plain)).toBe("done");

    const docs = await makeTask("文書だけ");
    await commitArtifact(docs, "d".repeat(40), []);
    expect(await finishedTaskStatus(docs)).toBe("done");
  });

  it("判定できなかったコミットは両面待ちで出し、分類し直すと解ける", async () => {
    const id = await makeTask("判定できない");
    const sha = "e".repeat(40);
    await commitArtifact(id, sha, null);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");
    const waiting = (await req("/v1/deploys")).body.waiting;
    expect(waiting[0].surfaces).toEqual(["hub", "console"]);

    await commitArtifact(id, sha, []);
    expect(await statusOf(id)).toBe("done");
  });

  it("一度含まれたコミットは、後の記録が含む一覧から外れても待ちに戻らない", async () => {
    const id = await makeTask("戻される変更");
    const sha = "1".repeat(40);
    await commitArtifact(id, sha, ["console"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");
    await post("/v1/deploys", { surface: "console", sha: HEAD, includes: [sha] });
    expect(await statusOf(id)).toBe("done");
    await post("/v1/deploys", { surface: "console", sha: "2".repeat(40), includes: [] });
    expect(await statusOf(id)).toBe("done");
    expect((await req("/v1/deploys")).body.waiting).toEqual([]);
  });

  it("GET /v1/deploys と POST の候補引きは索引で引き、読む行数が全体の件数によらない", async () => {
    // 済んだタスクとコミットの成果物をまとめて入れて、全体が増えても読む行数が増えないことを見る
    const stmts = [];
    for (let i = 0; i < 200; i++) {
      const hex = i.toString(16).padStart(16, "0");
      const sha = i.toString(16).padStart(40, "0");
      stmts.push(
        db
          .prepare(
            "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, NULL, NULL, ?, 'done', '', '{}', ?, ?)",
          )
          .bind(
            `tsk_${hex}`,
            `済んだタスク ${i}`,
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ),
        db
          .prepare(
            "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, NULL, 'commit', ?, NULL, ?, ?, ?)",
          )
          .bind(
            `art_${hex}`,
            `tsk_${hex}`,
            `https://github.com/sample-team/quartetto/commit/${sha}`,
            JSON.stringify({ deploy: { sha, surfaces: ["console"] } }),
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ),
      );
    }
    await db.batch(stmts);

    const recorder = recordReads(db);
    env = { DB: recorder.db, HUB_TOKEN: TOKEN } as Env;
    try {
      const res = await req("/v1/deploys");
      expect(res.status).toBe(200);
      const getRows = recorder.records.reduce((n, r) => n + r.rowsRead, 0);
      // 記録2行＋待ち0件。200件の済んだタスクは読まない
      expect(getRows).toBeLessThan(20);

      recorder.reset();
      const posted = await post("/v1/deploys", {
        surface: "hub",
        sha: "3".repeat(40),
        includes: ["4".repeat(40)],
      });
      expect(posted.status).toBe(200);
      const postRows = recorder.records.reduce((n, r) => n + r.rowsRead, 0);
      expect(postRows).toBeLessThan(40);
    } finally {
      env = { DB: db, HUB_TOKEN: TOKEN } as Env;
    }

    expect(
      await queryPlan(
        db,
        "SELECT id, title FROM tasks WHERE status = 'deploy_waiting' ORDER BY updated_at LIMIT 100",
        [],
      ),
    ).toContain("tasks_status_updated");
    expect(
      await queryPlan(db, "SELECT ref, data FROM artifacts WHERE kind = 'deployment'", []),
    ).toContain("artifacts_kind");
    expect(
      await queryPlan(
        db,
        "SELECT task_id, data FROM artifacts WHERE kind = 'commit' AND task_id IN (?)",
        ["tsk_0000000000000000"],
      ),
    ).toContain("artifacts_task");
    expect(
      await queryPlan(
        db,
        "SELECT DISTINCT task_id FROM artifacts INDEXED BY artifacts_deploy_sha WHERE kind = 'commit' AND task_id IS NOT NULL AND json_extract(data, '$.deploy.sha') IN (?)",
        [SHA_A],
      ),
    ).toContain("artifacts_deploy_sha");
  });

  it("記録と同じ sha と、記録の祖先の sha を後から付けても待ちに入らない。新しい sha は待ちに入る", async () => {
    const deployedSha = "9".repeat(40);
    await post("/v1/deploys", { surface: "console", sha: deployedSha, includes: [] });

    // 記録と同じ sha (includes は空)
    const same = await makeTask("同じ版を後から付ける");
    await commitArtifact(same, deployedSha, ["console"]);
    expect(await finishedTaskStatus(same)).toBe("done");

    // 記録の祖先 (登録時に mod が判定して satisfied に書く)
    const ancestor = await makeTask("祖先を後から付ける");
    await commitArtifact(ancestor, "7".repeat(40), ["console"], ["console"]);
    expect(await finishedTaskStatus(ancestor)).toBe("done");

    // 記録より新しい sha は待ちに入る
    const newer = await makeTask("新しい版");
    const newerSha = "6".repeat(40);
    await commitArtifact(newer, newerSha, ["console"]);
    expect(await finishedTaskStatus(newer)).toBe("deploy_waiting");

    // PUT /v1/artifacts で記録を付け直すと、その場で done に移る
    const putRes = await put("/v1/artifacts", {
      kind: "deployment",
      ref: "deployment:console",
      data: { sha: deployedSha, includes: [newerSha] },
    });
    expect(putRes.status).toBe(200);
    expect(await statusOf(newer)).toBe("done");
    expect((await req("/v1/deploys")).body.waiting).toEqual([]);
  });

  it("面が済んだのに待ちに残ったタスクは、同じ記録の再送 (changed:false) で done に移る", async () => {
    const id = await makeTask("詰まった待ち");
    const sha = "5".repeat(40);
    await commitArtifact(id, sha, ["hub"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");

    // 決め直しを通さずに記録だけ書き換わった状態を作る (付け直しで面が空になった詰まり)
    const recordSha = "8".repeat(40);
    await db
      .prepare("UPDATE artifacts SET data = ? WHERE kind = 'deployment' AND ref = 'deployment:hub'")
      .bind(JSON.stringify({ sha: recordSha, includes: [sha] }))
      .run();
    const stuck = (await req("/v1/deploys")).body.waiting;
    expect(stuck).toEqual([
      {
        task_id: id,
        title: "詰まった待ち",
        surfaces: [],
        commits: [{ sha, surfaces: [] }],
      },
    ]);
    expect(await statusOf(id)).toBe("deploy_waiting");

    const eventsBefore = await db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'deploy.recorded'")
      .first<{ n: number }>();
    const resent = await post("/v1/deploys", {
      surface: "hub",
      sha: recordSha,
      includes: [sha],
    });
    expect(resent.body.changed).toBe(false);
    expect(resent.body.waiting).toEqual([]);
    expect(await statusOf(id)).toBe("done");
    // 再送では出来事を足さない
    const eventsAfter = await db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'deploy.recorded'")
      .first<{ n: number }>();
    expect(eventsAfter?.n).toBe(eventsBefore?.n);
  });

  it("載せ直しで置き換わったコミットは superseded で待ちから外れ、登録し直しても戻らない", async () => {
    const id = await makeTask("載せ直した変更");
    const oldSha = "ab".repeat(20);
    const newSha = "cd".repeat(20);
    await commitArtifact(id, oldSha, ["hub"]);
    await commitArtifact(id, newSha, ["hub"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");

    // 新しいコミットだけデプロイしても、置き換わった前のコミットが残って待ちから抜けない
    await post("/v1/deploys", { surface: "hub", sha: HEAD, includes: [newSha] });
    expect(await statusOf(id)).toBe("deploy_waiting");

    const supersede = await put("/v1/artifacts", {
      kind: "commit",
      ref: `https://github.com/sample-team/quartetto/commit/${oldSha}`,
      task_id: id,
      state: "superseded",
    });
    expect(supersede.status).toBe(200);
    expect(supersede.body.state).toBe("superseded");
    expect(await statusOf(id)).toBe("done");
    expect((await req("/v1/deploys")).body.waiting).toEqual([]);

    // qt_artifact_upsert と同じく state 無しで deploy だけ送り直しても、state が保たれて待ちに戻らない
    const reregister = await put("/v1/artifacts", {
      kind: "commit",
      ref: `https://github.com/sample-team/quartetto/commit/${oldSha}`,
      task_id: id,
      data: { deploy: { sha: oldSha, surfaces: ["hub"] } },
    });
    expect(reregister.status).toBe(200);
    expect(reregister.body.state).toBe("superseded");
    expect(reregister.body.data.deploy.surfaces).toEqual(["hub"]);
    expect(await statusOf(id)).toBe("done");
    expect((await req("/v1/deploys")).body.waiting).toEqual([]);
    const artifacts = (await req(`/v1/artifacts?task_id=${id}&limit=200`)).body.items;
    expect(artifacts.find((a: Body) => a.ref.endsWith(oldSha))?.state).toBe("superseded");
  });

  it("superseded のコミットは待ちの一覧に出ず、積み上げの前のコミットは待つ", async () => {
    const id = await makeTask("積み上げた変更");
    const oldSha = "ef".repeat(20);
    const newSha = "12".repeat(20);
    await commitArtifact(id, oldSha, ["hub"]);
    await commitArtifact(id, newSha, ["hub"]);
    expect(await finishedTaskStatus(id)).toBe("deploy_waiting");

    // 祖先の前のコミットは superseded にならないので、新しい方だけのデプロイでは済まない
    await post("/v1/deploys", { surface: "hub", sha: HEAD, includes: [newSha] });
    expect(await statusOf(id)).toBe("deploy_waiting");
    const waiting = (await req("/v1/deploys")).body.waiting;
    expect(waiting).toEqual([
      {
        task_id: id,
        title: "積み上げた変更",
        surfaces: ["hub"],
        commits: [
          { sha: oldSha, surfaces: ["hub"] },
          { sha: newSha, surfaces: [] },
        ],
      },
    ]);

    await post("/v1/deploys", { surface: "hub", sha: HEAD, includes: [oldSha, newSha] });
    expect(await statusOf(id)).toBe("done");

    // superseded のコミットは、まだ待っているタスクの待ちの一覧にも出ない
    const replaced = await makeTask("置き換わった変更");
    const replacedSha = "34".repeat(20);
    const currentSha = "56".repeat(20);
    await commitArtifact(replaced, replacedSha, ["hub"]);
    await commitArtifact(replaced, currentSha, ["hub"]);
    await put("/v1/artifacts", {
      kind: "commit",
      ref: `https://github.com/sample-team/quartetto/commit/${replacedSha}`,
      task_id: replaced,
      state: "superseded",
    });
    expect(await finishedTaskStatus(replaced)).toBe("deploy_waiting");
    expect((await req("/v1/deploys")).body.waiting).toEqual([
      {
        task_id: replaced,
        title: "置き換わった変更",
        surfaces: ["hub"],
        commits: [{ sha: currentSha, surfaces: ["hub"] }],
      },
    ]);
  });
});
