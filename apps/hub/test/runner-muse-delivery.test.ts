import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { call, fakeMuse, input, withRunner } from "./runner-fixture.js";

it("Muse の一時受付を配送済みにせず、同じ指示を自動で送り直さない", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    faults.muse = true;
    const original = `        with (home/"received").open("x") as output:
            output.write(args[4])
        print('{"ok":true}')`;
    expect(fakeMuse).toContain(original);
    await writeFile(
      join(home, ".local/bin/qt-muse"),
      fakeMuse.replace(original, `        print('{"ok":true,"queued":true}')`),
      { mode: 0o700 },
    );
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      host_id: "mac-a",
      goal: "追加指示を待つ",
      acceptance: ["結果を返す"],
    });
    const lease_id = start.lease.id;
    const path = `starts/${start.request_id}`;
    await poll();
    expect((await call(path)).body).toMatchObject({ lease_id, status: "running" });
    await conductor("send", { lease_id, text: "続けてください" }, "unconfirmed-muse");
    await poll();
    await poll();

    const instruction = await call(`leases/${lease_id}/instructions`);
    expect(instruction.body.items).toEqual([
      expect.objectContaining({ state: "unknown", detail: expect.stringContaining("履歴") }),
    ]);
    expect((await call(path)).body).toMatchObject({
      lease_id,
      status: "held",
      result: { instruction: "unknown" },
    });
    expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
    await expect(access(join(home, "received"))).rejects.toMatchObject({ code: "ENOENT" });
    const operations = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
    expect(operations.filter((name) => name === "submit")).toHaveLength(1);
    expect(operations.filter((name) => name === "reply")).toHaveLength(1);
    await conductor("cancel", { lease_id });
    await poll();
    await writeFile(join(home, "stopped"), "");
    await poll();
    expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
  });
}, 30_000);

it("旧qt-museが返す確認済み応答を受理し、Hub応答を失っても一度だけ配送する", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    faults.muse = true;
    faults.loseDelivery = true;
    // 旧qt-museが保存を確認済みの場合は {ok:true} のみ返す。
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      host_id: "mac-a",
      goal: "旧クライアントの応答を確認",
      acceptance: ["同じ会話が終わる"],
    });
    const lease_id = start.lease.id;
    const text = "確認された指示";
    await poll();
    await conductor("send", { lease_id, text }, "legacy-confirmed-muse");
    await poll();
    expect(faults.loseDelivery).toBe(false);
    const delivered = await call(`leases/${lease_id}/instructions`);
    expect(delivered.body.items).toEqual([expect.objectContaining({ state: "delivered" })]);
    await poll();
    const terminal = await call(`starts/${start.request_id}`);
    expect(terminal.body).toMatchObject({
      lease_id,
      status: "finished",
      result: { summary: text },
    });
    const ops = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
    expect(ops.filter((op) => op === "submit")).toHaveLength(1);
    expect(ops.filter((op) => op === "reply")).toHaveLength(1);
    expect(ops.filter((op) => op === "archive")).toHaveLength(1);
  });
}, 30_000);
