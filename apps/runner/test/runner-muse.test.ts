import { MuseNotSent } from "@quartetto/core/pure/muse-run";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it, vi } from "vitest";
import { museControl } from "../runner/muse.js";
import { localCaps } from "../runner/runtime.js";
import { createMuseAdapter, museThreadControl, runQtMuse } from "../src/adapters/muse.js";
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
  await expect(createMuseAdapter(controlReply({ ok: true })).cancel(ctx)).resolves.toBeUndefined();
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
  expect(museThreadControl(caps)?.stopped(status, true)).toBe(false);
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

it("起動前の停止は操作先が同じ lease と task の未送信を明示したときだけ信じる", async () => {
  const before = {
    ...ctx,
    lease: { ...ctx.lease, external_ref: { runner_request_id: "start_test" } },
  };
  const answer = {
    state: "not_submitted",
    reason: "new_side_chat",
    lease_id: ctx.lease.id,
    task_id: ctx.lease.task_id,
  };
  const lookup = (body: object, lease = before as LeaseWithContext) =>
    museThreadControl(controlReply(body, 1))?.lookup(lease);
  await expect(lookup(answer)).rejects.toBeInstanceOf(MuseNotSent);
  await expect(lookup(answer, ctx)).rejects.toThrow("一致しません");
  for (const change of [
    { lease_id: "different" },
    { task_id: "different" },
    { reason: "toString" },
    { task_url: "https://muse.ai/thread/id" },
    { ok: true },
  ])
    await expect(lookup({ ...answer, ...change })).rejects.toThrow("一致しません");
  await expect(
    lookup({ state: "failed", error: "muse_not_sent:profile_busy" }),
  ).rejects.not.toBeInstanceOf(MuseNotSent);
});

it("空の出力、転送失敗、形式不正を区別し、標準出力や標準エラーを含めない", async () => {
  for (const [exitCode, stdout, reason] of [
    [1, "", "muse_empty_output"],
    [255, "", "muse_transport_failed"],
    [0, "非公開", "muse_invalid_output"],
    [0, "null", "muse_invalid_output"],
  ] as const) {
    const caps = controlReply({});
    if (!caps.museControl) throw new Error("missing");
    caps.museControl.run = async () => ({
      exitCode,
      stdout,
      stderr: "非公開",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    await expect(museThreadControl(caps)?.lookup(ctx)).rejects.toThrow(new Error(reason));
  }
});

it("照会は送信より早く打ち切り、時間切れを停止や完了の証拠にしない", async () => {
  const caps = controlReply({});
  if (!caps.museControl) throw new Error("missing");
  const run = vi.fn().mockRejectedValue(Object.assign(new Error(), { name: "TimeoutError" }));
  caps.museControl.run = run;
  const response = await createMuseAdapter(caps).status(ctx);
  expect(response).toMatchObject({
    state: "working",
    busy: null,
    observation_blocker: "muse_observation_unconfirmed",
  });
  expect(museThreadControl(caps)?.stopped(response, true)).toBe(false);
  expect(run.mock.calls[0]?.[1]).toBe(80_000);
  await expect(runQtMuse(caps, ctx, ["submit", "--goal", "本文"])).rejects.toThrow(
    "muse_command_timeout",
  );
  expect(run.mock.calls[1]?.[1]).toBeGreaterThan(240_000);
});
