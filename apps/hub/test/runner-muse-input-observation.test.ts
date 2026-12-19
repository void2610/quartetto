import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { call, env, fakeMuse, input, withRunner } from "./runner-fixture.js";

it("Muse の未観測では入力待ちを維持し、確認できた変化だけ通知する", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    faults.muse = true;
    const statusLine = '    if name=="status":\n';
    expect(fakeMuse).toContain(statusLine);
    await writeFile(
      join(home, ".local/bin/qt-muse"),
      fakeMuse.replace(
        statusLine,
        `    if name=="status":
        print((home/"observation.json").read_text())
        sys.exit(0)
`,
      ),
      { mode: 0o700 },
    );
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      host_id: "mac-a",
      goal: "試験入力の状態を確認",
      acceptance: ["結果を返す"],
    });
    const lease_id = start.lease.id;
    const current = async () => (await call(`starts/${start.request_id}`)).body;
    const eventCount = async () =>
      env.DB.prepare("SELECT count(*) FROM events WHERE type='worker.status' AND lease_id=?")
        .bind(lease_id)
        .first("count(*)");
    const observe = async (status: object) => {
      await writeFile(join(home, "observation.json"), JSON.stringify(status));
      await poll();
    };
    const inputStatus = {
      state: "needs_approval",
      permission_request: "確認その1",
      permission_digest: "approval-1",
    };
    await poll();
    await observe(inputStatus);
    const held = await current();
    const events = await eventCount();
    expect(held).toMatchObject({
      status: "held",
      result: { state: "needs_input", approval_waiting: true, permission_digest: "approval-1" },
    });

    // Mutex contention, the bounded read timing out, and an older client
    // without a busy reason must leave the existing approval intact.
    for (const unread of [
      { state: "busy", busy_reason: "profile_lock" },
      { state: "busy", observation_timed_out: true },
      { state: "busy" },
    ]) {
      await observe(unread);
      expect(await current()).toEqual(held);
      await observe(inputStatus);
      expect(await current()).toEqual(held);
      expect(await eventCount()).toBe(events);
    }

    await observe({
      ...inputStatus,
      permission_request: "確認その2",
      permission_digest: "approval-2",
    });
    expect(await current()).toMatchObject({
      status: "held",
      result: { state: "needs_input", permission_digest: "approval-2" },
    });
    expect(await eventCount()).toBe(Number(events) + 1);

    await observe({ state: "running", stop_visible: true, busy: true, thread_open_items: 1 });
    expect(await current()).toMatchObject({ status: "running" });
    expect(await eventCount()).toBe(Number(events) + 2);
    await observe({ state: "busy", observation_timed_out: true });
    expect(await current()).toMatchObject({ status: "running" });
    expect(await eventCount()).toBe(Number(events) + 2);
    expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
  });
}, 30_000);
