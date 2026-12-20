import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { projectBody } from "./fixtures.js";
import { call, env, input, runner } from "./runner-fixture.js";

const endpoint = `${runner}claim-batch?kinds=muse&assigned=all`;

it("bounds and authorizes a batch just like the individual Runner claim", async () => {
  expect((await call(endpoint, { keys: [] }, "relay")).status).toBe(400);
  expect((await call(endpoint, { keys: Array(9).fill("stale") }, "relay")).status).toBe(400);
  expect((await call(endpoint, { keys: ["not/a/key"] }, "relay")).status).toBe(400);
  expect((await call(endpoint, { keys: ["stale"] }, "other")).status).toBe(403);
  expect((await call(endpoint, { keys: ["stale"] }, "dot")).status).not.toBe(200);
  expect((await call(endpoint, { keys: ["a", "a", "b"] }, "relay")).body).toEqual({
    start: null,
    examined: 2,
  });
  expect((await call(`${runner}a/claim?kinds=muse`, {}, "relay")).status).toBe(404);
});

it("examines stale entries in order, grants once under concurrent claims, and leaves later jobs queued", async () => {
  const token = "a".repeat(43);
  const owner = "batch-fixture";
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    {
      id: owner,
      token_sha256: await sha256Hex(token),
      projects: ["game", "quartetto"],
      kinds: ["muse"],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  ]);
  const first = await externalStartId(owner, "batch-first");
  const later = await externalStartId(owner, "batch-later");
  try {
    for (const [request_id, project_id] of [
      ["batch-first", "game"],
      ["batch-later", "quartetto"],
    ]) {
      expect(
        (await call("external/starts", { ...input, request_id, project_id, kind: "muse" }, token))
          .status,
      ).toBe(202);
    }
    expect((await call(`${runner}poll?kinds=muse`, undefined, "relay")).body).toMatchObject({
      claim_batch: true,
      queued: expect.arrayContaining([first, later]),
    });
    const scan = () => call(endpoint, { keys: ["stale", first] }, "relay");
    const concurrent = await Promise.all([scan(), scan()]);
    const successes = concurrent.filter((r) => r.body.start);
    expect(successes).toHaveLength(1);
    expect(successes[0]?.body).toMatchObject({ examined: 2, start: { status: "starting" } });
    expect(successes[0]?.body.start.request_id).toBe(first);
    const grant = successes[0]?.body.start;
    const own = await call(`leases/${grant.lease_id}?runner_task=1`, undefined, "relay");
    expect(own.status).toBe(200);
    expect(own.body.runner_task).toMatchObject({ id: grant.task_id, project_id: "game" });
    for (const field of ["artifacts", "leases", "recent_events", "worker_start", "symptoms"]) {
      expect(own.body.runner_task).not.toHaveProperty(field);
    }
    const normal = await call(`leases/${grant.lease_id}`, undefined, "relay");
    expect(normal.body).not.toHaveProperty("runner_task");
    const outsider = await call(`leases/${grant.lease_id}?runner_task=1`, undefined, "other");
    expect(outsider.body).not.toHaveProperty("runner_task");
    expect((await call(`starts/${later}`)).body.status).toBe("queued");
  } finally {
    env.EXTERNAL_START_CLIENTS = undefined;
  }
});

it("keeps the wait timestamp for unchanged reasons across single and batch claims", async () => {
  const token = "b".repeat(43);
  const owner = "wait-fixture";
  const project = "wait-test";
  expect(
    (await call(`projects/${project}`, projectBody("Wait Test", null), "hub", "PUT")).status,
  ).toBe(200);
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    {
      id: owner,
      token_sha256: await sha256Hex(token),
      projects: [project],
      kinds: ["muse"],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  ]);
  const id = await externalStartId(owner, "stable-wait");
  const single = () => call(`${runner}${id}/claim?kinds=muse`, {}, "relay");
  const batch = () => call(endpoint, { keys: [id] }, "relay");
  const read = () => call(`starts/${id}`);
  const state = async (value: "active" | "archived") =>
    env.DB.prepare("UPDATE projects SET status=? WHERE id=?").bind(value, project).run();
  try {
    const created = await call(
      "external/starts",
      { ...input, request_id: "stable-wait", project_id: project, kind: "muse" },
      token,
    );
    expect(created.status).toBe(202);
    expect((await call(`${runner}poll?kinds=muse`, undefined, "relay")).body.queued).toContain(id);
    await state("archived");
    expect(await single()).toMatchObject({ status: 200, body: { start: null } });
    const first = (await read()).body;
    expect(first).toMatchObject({ status: "queued", reason: "project_archived" });
    await env.DB.prepare("UPDATE worker_starts SET updated_at=? WHERE request_id=?")
      .bind("2025-01-01T00:00:00.000Z", id)
      .run();
    for (const claim of [single, batch, batch]) expect((await claim()).body.start).toBeNull();
    expect((await read()).body).toMatchObject({
      status: "queued",
      reason: "project_archived",
      updated_at: "2025-01-01T00:00:00.000Z",
    });
    await env.DB.prepare("UPDATE tasks SET status='in_progress' WHERE id=?")
      .bind(first.task_id)
      .run();
    expect((await batch()).body.start).toBeNull();
    const changed = (await read()).body;
    expect(changed).toMatchObject({ status: "queued", reason: "task_changed" });
    expect(changed.updated_at).not.toBe("2025-01-01T00:00:00.000Z");
    await env.DB.prepare("UPDATE tasks SET status='open' WHERE id=?").bind(first.task_id).run();
    await state("active");
    expect((await single()).body.start).toMatchObject({ status: "starting", reason: null });
  } finally {
    await state("active");
    env.EXTERNAL_START_CLIENTS = undefined;
  }
});
