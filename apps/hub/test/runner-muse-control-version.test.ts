import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { controlRunnerStart } from "../src/routes/starts.js";
import { call, env, fakeMuse, input, runner, withRunner } from "./runner-fixture.js";

it("Muse activity reports preserve an exact cancel fence without weakening later control", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    faults.muse = true;
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    const started = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      host_id: "mac-a",
      goal: "監視の進捗と停止版を別に扱う",
      acceptance: ["停止対象を変えない"],
    });
    const lease_id = started.lease.id;
    const key = started.request_id;
    const path = `starts/${key}`;
    await poll();
    const base = (await call(path)).body;
    expect(base.status).toBe("running");
    const activity = {
      activity_text: "Progress without state change",
      last_activity_at: new Date().toISOString(),
    };
    expect(
      (
        await call(
          `${runner}${key}/report`,
          {
            lease_id,
            version: base.version,
            status: "running",
            external_ref: base.external_ref,
            progress_observation: "unconfirmed",
            activity,
          },
          "relay",
        )
      ).status,
    ).toBe(200);
    expect((await call(path)).body.version).toBe(base.version);
    expect((await call(`leases/${lease_id}`)).body.activity_text).toBe(activity.activity_text);
    const fence = { project: "quartetto", version: base.version };
    const cancelled = await controlRunnerStart(env, key, { lease_id, action: "cancel" }, fence);
    expect(cancelled).toMatchObject({ version: base.version + 1, control: "cancel" });
    await expect(
      controlRunnerStart(env, key, { lease_id, action: "close" }, fence),
    ).rejects.toMatchObject({ code: "stale_base" });
    const olderReport = await call(
      `${runner}${key}/report`,
      {
        lease_id,
        version: base.version,
        status: "running",
        external_ref: base.external_ref,
        progress_observation: "unconfirmed",
        activity: { ...activity, activity_text: "Stale input telemetry" },
      },
      "relay",
    );
    expect(olderReport.status).toBe(409);
    expect((await call(path)).body).toMatchObject({ version: base.version + 1, control: "cancel" });
    expect((await call(`leases/${lease_id}`)).body).toMatchObject({
      status: "active",
      activity_text: activity.activity_text,
    });
  });
}, 30_000);
