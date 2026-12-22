import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { call, fakeMuse, input, withRunner } from "./runner-fixture.js";

it("終わった会話の報告が規則に合わなくても、取り消せば停止ボタンを探さず担当を返す", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    expect(fakeMuse).toContain("task_id=task,status");
    await writeFile(
      join(home, ".local/bin/qt-muse"),
      fakeMuse.replace("task_id=task,status", 'task_id="tsk_ffffffffffffffff",status'),
      { mode: 0o700 },
    );
    const start = await launch({
      project_id: "quartetto",
      kind: "muse",
      host_id: "mac-a",
      goal: "報告が規則に合わない試験",
      acceptance: ["結果を返す"],
    });
    await writeFile(join(home, "received"), "完了");
    await poll();
    expect(await start.read()).toMatchObject({ status: "held" });
    await start.control("cancel");
    await poll();
    expect(await start.read()).toMatchObject({ status: "failed", control_pending: null });
    expect((await call(`leases/${start.lease_id}`)).body.status).toBe("released");
    const ops = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
    expect(ops).not.toContain("cancel");
  });
}, 30_000);
