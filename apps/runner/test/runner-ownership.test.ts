import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkpoint, inspect } from "../runner/ownership.js";
import type { ProcessRun } from "../src/caps.js";

const id = { request_id: "request", task_id: "tsk_a", lease_id: "lse_a", kind: "antigravity" };
let root: string;
async function launch(gui = true) {
  root = mkdtempSync(join(tmpdir(), "qt-ownership-"));
  vi.stubEnv("HOME", root);
  const dir = join(root, ".local/share/quartetto/antigravity", id.lease_id);
  await checkpoint(id, { run_dir: dir, gui_session: gui });
  writeFileSync(join(dir, "brief.txt"), "QT-LEASE: lse_a\nQT-TASK: tsk_a\n");
  writeFileSync(join(dir, "pid"), "123");
  const run = vi.fn<ProcessRun>(async () => ({
    stdout: `/bin/sh ${dir}/run.sh`,
    stderr: "",
    exitCode: 0,
    isStdoutTruncated: false,
    isStderrTruncated: false,
  }));
  return { dir, run };
}
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

it("GUI の起動中は仲介プロセスを操作せず、次の照会で Worker だけを照合する", async () => {
  const { dir, run } = await launch();
  expect(await inspect(id, run)).toEqual({ source: "launching" });
  writeFileSync(join(dir, "run.pid"), "");
  expect(await inspect(id, run)).toEqual({ source: "launching" });
  expect(run).not.toHaveBeenCalled();
  writeFileSync(join(dir, "run.pid"), "456");
  expect(await inspect(id, run)).toMatchObject({
    source: "process",
    exit: null,
    ref: { pid: 456 },
  });
  expect(run).toHaveBeenCalledWith(["ps", "-ww", "-p", "456", "-o", "command="]);
});

it("不正な記録や時間が経った起動は人の確認を待つ", async () => {
  const { dir, run } = await launch();
  await expect(inspect({ ...id, task_id: "tsk_b" }, run)).rejects.toThrow("一致しません");
  utimesSync(join(dir, "pid"), 0, 0);
  await expect(inspect(id, run)).rejects.toThrow("PID が不明");
  writeFileSync(join(dir, "run.pid"), "0");
  await expect(inspect(id, run)).rejects.toThrow("PID が不明");
  expect(run).not.toHaveBeenCalled();
});

it("直接実行した CLI は pid を照合する", async () => {
  const { run } = await launch(false);
  expect(await inspect(id, run)).toMatchObject({
    source: "process",
    exit: null,
    ref: { pid: 123 },
  });
});
