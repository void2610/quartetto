import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it, vi } from "vitest";
import { museControl } from "../runner/muse.js";
import { localCaps } from "../runner/runtime.js";
import { createMuseAdapter, museThreadControl } from "../src/adapters/muse.js";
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
  expect(argv[0]).toBe("ssh"); // Runner の PATH を使い、NixOS に /usr/bin/ssh を要求しない。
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

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_1010101010101010",
    task_id: "tsk_1010101010101010",
    external_ref: { runner_request_id: "start_test", task_url: "https://muse.ai/thread/test" },
  },
  agent: { id: "muse", kind: "muse", config: { control_host: "browser" } },
  worker: { id: "muse", kind: "muse", capabilities: [], config: {} },
  project: { id: "demo", repo: null, config: {} },
};

function controlReply(body: object, exitCode = 0) {
  const caps = localCaps(vi.fn(), "worker");
  caps.museControl = {
    host: "browser",
    run: async () => ({
      exitCode,
      stdout: JSON.stringify(body),
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    }),
  };
  return caps;
}

it("SSH が正常終了しても復旧はエラーとして扱い、停止の結果は未確認にする", async () => {
  const error = "Muse の起動記録がありません";
  const caps = controlReply({ state: "failed", error });
  const adapter = createMuseAdapter(caps);
  await expect(museThreadControl(caps)?.lookup(ctx)).rejects.toThrow(error);
  await expect(adapter.cancel(ctx)).resolves.toBe("unconfirmed");
  await expect(adapter.interrupt?.(ctx)).resolves.toBe("unconfirmed");
});

it.each([0, 1])(
  "プロファイルが使用中のとき状態は再確認し、停止は未送信にする (終了コード %i)",
  async (code) => {
    const adapter = createMuseAdapter(controlReply({ state: "busy", error: "使用中" }, code));
    await expect(adapter.status(ctx)).resolves.toMatchObject({ state: "working", busy: null });
    await expect(adapter.cancel(ctx)).resolves.toBe("not_clicked");
  },
);

it("停止の受付は明示的な成功応答で確認する", async () => {
  await expect(createMuseAdapter(controlReply({})).cancel(ctx)).resolves.toBe("unconfirmed");
  await expect(createMuseAdapter(controlReply({ ok: true }, 1)).cancel(ctx)).resolves.toBe(
    "unconfirmed",
  );
  await expect(createMuseAdapter(controlReply({ ok: true })).cancel(ctx)).resolves.toBe(
    "unconfirmed",
  );
  await expect(
    createMuseAdapter(controlReply({ ok: true, clicked: false })).cancel(ctx),
  ).resolves.toBe("not_clicked");
  await expect(
    createMuseAdapter(controlReply({ ok: true, clicked: true })).cancel(ctx),
  ).resolves.toBe("clicked");
});

it("照会の時間切れを停止・アイドルの証拠に数えない", async () => {
  const caps = controlReply({ state: "busy", observation_timed_out: true });
  const status = await createMuseAdapter(caps).status(ctx);
  expect(status).toMatchObject({
    state: "working",
    note: expect.stringContaining("時間切れ"),
    busy: null,
    stop_visible: null,
    thread_open_items: null,
  });
  expect(status).not.toHaveProperty("progress_observation");
  expect(museThreadControl(caps)?.stopped(status)).toBe(false);
});

it("明示したプロファイル競合だけを短い停止の未クリックとみなす", async () => {
  const caps = controlReply({ state: "busy", busy_reason: "profile_lock" }, 1);
  const adapter = createMuseAdapter(caps);
  await expect(adapter.status(ctx)).resolves.toMatchObject({
    observation_blocker: "muse_profile_lock",
  });
  await expect(adapter.cancel(ctx, { shortProfileLock: true })).resolves.toBe("not_clicked");
  const unclassified = createMuseAdapter(controlReply({ state: "busy" }, 1));
  await expect(unclassified.cancel(ctx, { shortProfileLock: true })).resolves.toBe("unconfirmed");
});
