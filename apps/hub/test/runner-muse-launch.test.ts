import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { museLaunchIssue } from "../src/muse-launch.js";
import { call, fakeMuse, input, withRunner } from "./runner-fixture.js";

const work = {
  project_id: "quartetto",
  kind: "muse",
  host_id: "mac-a",
  goal: "読み取り",
  acceptance: ["確認する"],
};
const proof =
  '    print(json.dumps(dict(state="not_submitted",lease_id=lease,task_id=task,reason="new_side_chat",error="非公開")))\n    sys.exit(1)';
const setup = fakeMuse.split('if name=="submit":')[0];

it("MCP の起動と照会で未送信を区別し、実行枠を返して次の依頼を起こす", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    const path = join(home, ".local/bin/qt-muse");
    await writeFile(path, `${setup}if name=="submit":\n${proof}`, { mode: 0o700 });
    const first = await launch(work);
    const issue = { delivery_status: "not_sent", failure_code: "new_side_chat" };
    expect(await first.receipt()).toMatchObject({ ...issue, worker_status: "failed" });
    const run = await first.read();
    expect(run).toMatchObject({ ...issue, status: "failed", control_pending: null });
    expect(JSON.stringify(run)).not.toContain("非公開");
    expect((await call(`leases/${first.lease_id}`)).body.status).toBe("released");
    await writeFile(path, fakeMuse);
    const next = await launch(work);
    expect(await next.read()).toMatchObject({ status: "running" });
    expect(next.lease_id).not.toBe(first.lease_id);
    await writeFile(join(home, "received"), "完了");
    await poll();
    expect(await next.read()).toMatchObject({ status: "finished" });
  });
}, 30000);

it("応答を失った起動は再送せず、取消後に同じ担当の未送信が確定した時点で返す", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    await writeFile(join(home, ".local/bin/qt-muse"), `${setup}if name=="lookup":\n${proof}`, {
      mode: 0o700,
    });
    const start = await launch(work);
    expect(await start.read()).toMatchObject({
      status: "held",
      delivery_status: "unknown",
      failure_code: "empty_output",
    });
    expect((await call(`leases/${start.lease_id}`)).body.status).toBe("active");
    await start.control("cancel");
    await poll();
    expect(await start.read()).toMatchObject({
      status: "failed",
      delivery_status: "not_sent",
      control_pending: null,
      cancellation: { stop_attempt_recorded: false },
    });
    expect((await call(`leases/${start.lease_id}`)).body.status).toBe("released");
    expect((await readFile(join(home, "operations"), "utf8")).trim().split("\n")).toEqual([
      "submit",
      "lookup",
    ]);
  });
}, 30000);

it("MCP の再接続は起動先不明の同じ会話だけを確かめ、再送しない", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    const path = join(home, ".local/bin/qt-muse");
    await writeFile(
      path,
      fakeMuse.replace(
        'if name=="submit":',
        `if name=="submit":
    print(json.dumps(dict(state="failed",error="muse_delivery_unconfirmed")))
    sys.exit(1)
if name=="lookup":
    assert args==["lookup","--refresh"]
    print(json.dumps(dict(task_url=url)))
    sys.exit(0)
if name=="submit":`,
      ),
      { mode: 0o700 },
    );
    const start = await launch(work);
    expect(await start.read()).toMatchObject({
      status: "held",
      delivery_status: "unknown",
      can_reconnect: true,
    });
    const pending = await start.control("reconnect");
    expect(pending).toMatchObject({
      status: "held",
      connection_status: "reconnecting",
      can_reconnect: false,
    });
    await poll();
    const run = await start.read();
    expect(run).toMatchObject({
      status: "running",
      delivery_status: "confirmed",
      connection_status: "responding",
    });
    expect(JSON.stringify(run)).not.toContain("muse.ai");
    await writeFile(join(home, "received"), "完了");
    await poll();
    expect(await start.read()).toMatchObject({ status: "finished" });
    expect(
      (await readFile(join(home, "operations"), "utf8"))
        .trim()
        .split("\n")
        .filter((k) => k === "submit" || k === "lookup"),
    ).toEqual(["submit", "lookup"]);
  });
}, 30000);

it("送信後に状態照会の応答だけ失った場合は再送せず、同じ担当で回復できる", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    const path = join(home, ".local/bin/qt-muse");
    await writeFile(path, fakeMuse, { mode: 0o700 });
    const start = await launch(work);
    await poll();
    expect(await start.read()).toMatchObject({ connection_status: "responding" });
    await writeFile(
      path,
      fakeMuse.replace('if name=="status":', 'if name=="status":\n        sys.exit(1)'),
    );
    await poll();
    const issue = {
      delivery_status: "confirmed",
      failure_code: "empty_output",
      connection_status: "observation_failed",
      can_reconnect: false,
    };
    expect(await start.read()).toMatchObject({ ...issue, status: "held" });
    expect(await start.receipt()).toMatchObject({ ...issue, worker_status: "held" });
    expect((await call(`leases/${start.lease_id}`)).body.status).toBe("active");
    await writeFile(path, fakeMuse);
    await writeFile(join(home, "received"), "復帰");
    await poll();
    const done = await start.read();
    expect(done).toMatchObject({ status: "finished", connection_status: "responding" });
    expect(done).not.toHaveProperty("failure_code");
    expect(
      (await readFile(join(home, "operations"), "utf8"))
        .split("\n")
        .filter((op) => op === "submit"),
    ).toHaveLength(1);
  });
}, 30000);

it("旧 Runner の照会失敗も前の応答済み表示に戻さず、診断の内容は公開しない", () => {
  const failure = museLaunchIssue({
    kind: "muse",
    status: "held",
    reason: "Worker を照合できません。 Error: qt-muse の出力を解釈できません: 非公開",
    external_ref: { task_url: "https://muse.ai/thread/target", muse_observation: "responding" },
  });
  expect(failure).toMatchObject({
    delivery_status: "confirmed",
    connection_status: "observation_failed",
    failure_code: "invalid_output",
  });
  expect(JSON.stringify(failure)).not.toContain("非公開");
});
