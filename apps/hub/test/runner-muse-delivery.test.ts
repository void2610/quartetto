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

for (const action of ["interrupt", "cancel"] as const) {
  it(`Muse の ${action} は未クリックを再確認し、押せた後は停止を待つ`, async () => {
    await withRunner(input, async ({ home, conductor, poll, faults }) => {
      faults.muse = true;
      const original = `    elif name=="cancel":
        print('{"ok":true}')`;
      expect(fakeMuse).toContain(original);
      const stoppedMarker = '        elif (home/"stopped").exists():';
      expect(fakeMuse).toContain(stoppedMarker);
      const fake = fakeMuse
        .replace(
          stoppedMarker,
          `        elif (home/"stop-observation").exists():
            snapshot=dict(state="running",busy=False,stop_visible=False,panel_status="リンク済み")
            open_items=(home/"stop-observation").read_text()
            if open_items != "missing":
                snapshot["thread_open_items"]=int(open_items)
            print(json.dumps(snapshot))
${stoppedMarker}`,
        )
        .replace(
          original,
          `    elif name=="cancel":
        if (home/"button-ready").exists():
            with (home/"button-clicked").open("x") as output:
                print("clicked",file=output)
            print('{"ok":true,"clicked":true}')
        else:
            print('{"ok":true,"clicked":false}')`,
        );
      await writeFile(join(home, ".local/bin/qt-muse"), fake, { mode: 0o700 });
      const start = await conductor("start", {
        project_id: "quartetto",
        agent_id: "muse",
        host_id: "mac-a",
        goal: "停止ボタンの再確認",
        acceptance: ["結果を返す"],
      });
      const lease_id = start.lease.id;
      const path = `starts/${start.request_id}`;
      await poll();
      const running = (await call(path)).body;
      expect(running.status).toBe("running");
      expect((await call(`${path}/control`, { lease_id, action })).status).toBe(200);
      await poll();
      const pending = (await call(path)).body;
      expect(pending.result?.interrupt_requested).not.toBe(true);
      expect(pending.external_ref?.cancel_requested).not.toBe(true);
      expect(pending.external_ref?.cancel_click_acknowledged).not.toBe(true);
      await writeFile(join(home, "button-ready"), "");
      await poll();
      expect(await readFile(join(home, "button-clicked"), "utf8")).toBe("clicked\n");
      await poll();
      const ops = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
      expect(ops.filter((op) => op === "cancel")).toHaveLength(2);
      for (const observation of ["1", "missing"]) {
        await writeFile(join(home, "stop-observation"), observation);
        await poll();
        const waiting = (await call(path)).body;
        expect(waiting.result?.interrupted).not.toBe(true);
        if (action === "cancel") {
          expect(waiting.status).toBe("held");
          expect(waiting.external_ref?.cancel_click_acknowledged).toBe(true);
        }
        expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
        const waitingOps = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
        expect(waitingOps.filter((op) => op === "cancel")).toHaveLength(2);
        expect(waitingOps.filter((op) => op === "archive")).toHaveLength(0);
      }
      await writeFile(join(home, "stop-observation"), "0");
      await poll();
      await poll();
      if (action === "interrupt") {
        expect((await call(path)).body).toMatchObject({ result: { interrupted: true } });
        expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
        await conductor("cancel", { lease_id });
        await poll();
        await poll();
      } else {
        expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
        expect((await call(path)).body.external_ref?.cancel_click_acknowledged).toBe(true);
        const finalOps = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
        expect(finalOps.filter((op) => op === "cancel")).toHaveLength(2);
        expect(finalOps.filter((op) => op === "archive")).toHaveLength(1);
      }
    });
  }, 30_000);
}

it("Muse の停止操作の応答が失われても、停止を二重送信しない", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    faults.muse = true;
    const original = `    elif name=="cancel":
        print('{"ok":true}')`;
    expect(fakeMuse).toContain(original);
    await writeFile(
      join(home, ".local/bin/qt-muse"),
      fakeMuse.replace(
        original,
        `    elif name=="cancel":
        sys.exit(1)`,
      ),
      { mode: 0o700 },
    );
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      host_id: "mac-a",
      goal: "停止の結果が返らない試験",
      acceptance: ["結果を返す"],
    });
    await poll();
    const lease_id = start.lease.id;
    const path = `starts/${start.request_id}`;
    expect((await call(`${path}/control`, { lease_id, action: "interrupt" })).status).toBe(200);
    await poll();
    await poll();
    const ops = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
    expect(ops.filter((op) => op === "cancel")).toHaveLength(1);
    expect((await call(path)).body).toMatchObject({
      status: "held",
      result: { interrupt_requested: true },
    });
  });
}, 30_000);
