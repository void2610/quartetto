import { expect, it } from "vitest";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, input, runner } from "./runner-fixture.js";

it("continues past eight unchanged waits and rechecks head after wrapping", async () => {
  const poll = () => call(`${runner}poll?kinds=muse&assigned=all`, undefined, "relay");
  const requestIds = [...Array.from({ length: 8 }, (_, index) => `blocked-${index}`), "ready"];
  const keys: string[] = [];
  for (const request_id of requestIds) {
    const project_id = request_id === "ready" ? "quartetto" : "game";
    keys.push((await startOnMcp(env, { ...input, request_id, project_id, kind: "muse" })).key);
  }
  await poll();
  await poll();
  await env.DB.prepare("UPDATE projects SET status='archived' WHERE id='game'").run();
  for (const [index, key] of keys.entries()) {
    const at = `2025-01-01T00:00:0${index}.000Z`;
    const reason = index < 8 ? "project_archived" : null;
    expect(
      (
        await env.DB.prepare("UPDATE worker_starts SET updated_at=?,reason=? WHERE request_id=?")
          .bind(at, reason, key)
          .run()
      ).meta.changes,
    ).toBe(1);
  }
  const blocked = keys.slice(0, 8);
  for (let round = 0; round < 3; round++) {
    const page = (await poll()).body.queued;
    expect(page).toEqual(blocked);
    const claim = await call(
      `${runner}claim-batch?kinds=muse&assigned=all`,
      { keys: page },
      "relay",
    );
    expect(claim.body).toEqual({ start: null, examined: 8 });
  }
  const page = (cursor?: string) =>
    call(
      `${runner}poll?kinds=muse&assigned=all&queue_page=1${cursor ? `&queue_cursor=${encodeURIComponent(cursor)}` : ""}`,
      undefined,
      "relay",
    );
  expect((await page("bad cursor")).status).toBe(400);
  const first = (await page()).body;
  expect(first.queued).toEqual(blocked);
  expect(first.queue_cursor_next).toEqual(expect.any(String));
  const second = (await page(first.queue_cursor_next)).body;
  expect(second).toMatchObject({ queued: [keys[8]], queue_cursor_next: null });
  const tail = await call(
    `${runner}claim-batch?kinds=muse&assigned=all`,
    { keys: second.queued },
    "relay",
  );
  expect(tail.body).toMatchObject({
    examined: 1,
    start: { request_id: keys[8], status: "starting" },
  });

  // 同じプロファイルの Muse は送信中の依頼があると割り当てないため、先の送信を終えたことにする
  await env.DB.prepare("UPDATE worker_starts SET status='running' WHERE status='starting'").run();
  await env.DB.prepare("UPDATE projects SET status='active' WHERE id='game'").run();
  const wrapped = (await page()).body;
  expect(wrapped.queued).toEqual(blocked);
  expect(wrapped.queue_cursor_next).toBeNull();
  const head = await call(
    `${runner}claim-batch?kinds=muse&assigned=all`,
    { keys: wrapped.queued },
    "relay",
  );
  expect(head.body).toMatchObject({
    examined: 1,
    start: { request_id: keys[0], status: "starting" },
  });
});
