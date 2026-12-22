import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ABANDONED_CANCEL_MS, releaseAbandonedCancels } from "../src/abandoned-cancel.js";
import { controlRunnerStart } from "../src/routes/starts.js";
import { call, env, fakeMuse, input, withRunner } from "./runner-fixture.js";

it("取り消しを受けたまま Runner が戻らない作業だけを Hub が取り消し済みにして lease を返す", async () => {
  await withRunner(input, async ({ home, launch, faults }) => {
    faults.muse = true;
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    const started = await launch({
      project_id: "quartetto",
      kind: "muse",
      host_id: "mac-a",
      goal: "止まった Runner の取り消しを解放する",
      acceptance: ["lease が残らない"],
    });
    const { key, lease_id } = started;
    const taskStatus = () =>
      env.DB.prepare("SELECT t.status FROM tasks t JOIN leases l ON l.task_id=t.id WHERE l.id=?")
        .bind(lease_id)
        .first<string>("status");
    const base = (await call(`starts/${key}`)).body;
    expect(base.status).toBe("running");
    await controlRunnerStart(
      env,
      key,
      { lease_id, action: "cancel" },
      { project: "quartetto", version: base.version },
    );
    const later = Date.now() + ABANDONED_CANCEL_MS + 60_000;
    await env.DB.prepare(
      "INSERT INTO runner_nodes(host_id,key_id,enabled,checked_at) VALUES('mac-a','k-mac-a',1,?) ON CONFLICT(host_id) DO UPDATE SET checked_at=excluded.checked_at",
    )
      .bind(new Date(later).toISOString())
      .run();
    expect(await releaseAbandonedCancels(env, later)).toBe(0);
    expect((await call(`leases/${lease_id}`)).body.status).toBe("active");

    await env.DB.prepare("UPDATE runner_nodes SET checked_at=? WHERE host_id='mac-a'")
      .bind(new Date(Date.now()).toISOString())
      .run();
    expect(await releaseAbandonedCancels(env, Date.now() + 60_000)).toBe(0);
    expect(await taskStatus()).toBe("in_progress");
    expect(await releaseAbandonedCancels(env, later)).toBe(1);
    expect(await taskStatus()).toBe("interrupted");
    expect((await call(`starts/${key}`)).body).toMatchObject({
      status: "failed",
      reason: "cancelled",
    });
    expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
    const released = await env.DB.prepare(
      "SELECT payload FROM events WHERE lease_id=? AND type='lease.released'",
    )
      .bind(lease_id)
      .all<{ payload: string }>();
    expect(released.results.map((r) => JSON.parse(r.payload))).toEqual([{ reason: "cancelled" }]);
    expect(await releaseAbandonedCancels(env, later)).toBe(0);
  });
}, 30_000);
