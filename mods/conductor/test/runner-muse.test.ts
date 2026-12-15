import { expect, it, vi } from "vitest";
import { museControl } from "../runner/muse.js";
import { localCaps } from "../runner/runtime.js";
import type { ProcessRun } from "../src/caps.js";

it("Runner の SSH は設定した操作ホストで qt-muse だけを呼び、本文を引数に含めない", async () => {
  const exec = vi.fn<ProcessRun>();
  const control = museControl("worker", exec, {
    QT_MUSE_CONTROL_HOST: "control",
    QT_MUSE_SSH_HOST: "studio.local",
  });
  const request = {
    lease_id: "lse_1010101010101010",
    task_id: "tsk_1010101010101010",
    args: ["submit", "--goal", "本文 ' 記号 | 改行\nの確認"],
  };
  await control?.run(request, 2000);
  expect(exec).toHaveBeenCalledOnce();
  const first = exec.mock.calls[0];
  if (!first) throw new Error("操作先がありません");
  const [argv, opts] = first;
  expect(argv).toContain("StrictHostKeyChecking=yes");
  expect(argv).toContain("BatchMode=yes");
  expect(argv.at(-2)).toBe("studio.local");
  expect(argv.at(-1)).toContain('exec "$HOME/.local/bin/qt-muse" runner');
  expect(argv.join(" ")).not.toContain("本文");
  expect(JSON.parse(opts?.stdin ?? "")).toEqual(request);
  const caps = localCaps(vi.fn(), "worker");
  for (const name of ["ssh", "/usr/bin/ssh"])
    expect(() => caps.processRun([name, "other"])).toThrow("自ホスト");
});

it("Muse は明示した接続だけを使う", () => {
  expect(museControl("worker", vi.fn(), {})).toBeUndefined();
  expect(museControl("worker", vi.fn(), { QT_MUSE_CONTROL_HOST: "worker" })?.host).toBe("worker");
  for (const alias of [undefined, "-bad", "unknown host", "wrong/host"])
    expect(() =>
      museControl("worker", vi.fn(), { QT_MUSE_CONTROL_HOST: "control", QT_MUSE_SSH_HOST: alias }),
    ).toThrow("操作ホスト");
});
