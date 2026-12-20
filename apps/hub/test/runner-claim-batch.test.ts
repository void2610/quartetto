import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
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
