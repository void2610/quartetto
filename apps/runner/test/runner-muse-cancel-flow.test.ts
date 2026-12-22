import { expect, it, vi } from "vitest";
import { inspect } from "../runner/ownership.js";
import { createRunner } from "../runner/runner.js";
import type { Caps, HubFetch } from "../src/caps.js";

vi.mock("../runner/ownership.js", () => ({ inspect: vi.fn() }));
vi.mock("../runner/outbox.js", () => ({
  openOutbox: () => ({
    close() {},
    has: () => false,
    pending: () => null,
    reconcile() {},
    save() {},
    acknowledge() {},
  }),
}));

it.each([
  ["明示した停止", "cancel", "owned", ["status", "cancel", "status"], undefined, false, false],
  ["停止指定なし", null, "owned", ["status", "status"], undefined, false, false],
  ["会話の照合に失敗", "cancel", "other", [], undefined, false, false],
  [
    "一致する会話のパネルで停止確認済み",
    "cancel",
    "owned",
    ["status", "archive"],
    {
      state: "needs_input",
      stop_visible: false,
      busy: false,
      thread_open_items: 0,
      panel_status: "リンク済み",
    },
    true,
    false,
  ],
  [
    "停止ボタンは無いがパネルの帰属が不明",
    "cancel",
    "owned",
    ["status", "cancel", "status", "cancel"],
    {
      state: "needs_input",
      stop_visible: false,
      busy: false,
      thread_open_items: 0,
      panel_status: "unknown",
      panel_state: "unknown",
    },
    false,
    false,
  ],
  [
    "停止ボタンは無いがパネルを読めない",
    "cancel",
    "owned",
    ["status", "cancel", "status", "cancel"],
    { state: "needs_input", stop_visible: false, busy: false, thread_open_items: 0 },
    false,
    false,
  ],
  [
    "プロファイルを照会できない",
    "cancel",
    "owned",
    ["status", "cancel", "status", "cancel"],
    { state: "busy" },
    false,
    false,
  ],
  [
    "送信済みの停止はパネル表示名を返さない従来の照会でも確認できる",
    "cancel",
    "owned",
    ["status", "archive"],
    { state: "running", stop_visible: false, busy: false, thread_open_items: 0 },
    true,
    true,
  ],
  [
    "タスクごと取り消され、返事を書く前に自分で止まっていて停止ボタンが無い",
    "task",
    "owned",
    ["status", "cancel", "status", "archive"],
    { state: "needs_input", stop_visible: false, busy: false, panel_status: "リンク済み" },
    false,
    false,
  ],
  [
    "返事を書く前に自分で止まっていて、停止ボタンが無い",
    "cancel",
    "owned",
    ["status", "cancel", "status", "archive"],
    { state: "needs_input", stop_visible: false, busy: false, panel_status: "リンク済み" },
    false,
    false,
  ],
  [
    "返事を書く前に止まり、項目の件数が出ない",
    "cancel",
    "owned",
    ["status", "archive"],
    { state: "needs_input", stop_visible: false, busy: false, panel_status: "リンク済み" },
    true,
    true,
  ],
  [
    "送信済みでも帰属不明のパネルでは停止扱いにせず再送しない",
    "cancel",
    "owned",
    ["status", "status"],
    {
      state: "running",
      stop_visible: false,
      busy: false,
      thread_open_items: 0,
      panel_state: "unknown",
    },
    false,
    true,
  ],
  [
    "プロファイルが埋まっていたら停止を遅らせ、3回目だけ短く待つ",
    "cancel",
    "owned",
    ["status", "status", "status", "cancel"],
    { state: "busy", busy_reason: "profile_lock" },
    false,
    false,
  ],
  [
    "Runner の所有が確実で、操作先の記録も Hub の URL も無い",
    "cancel",
    "missing-receipt",
    ["lookup", "lookup"],
    { state: "missing_launch_receipt", error: "Muse の起動記録がありません" },
    false,
    false,
  ],
  [
    "Hub に URL が残るが操作先に起動記録が無い",
    "cancel",
    "owned",
    ["status", "status"],
    { state: "missing_launch_receipt", error: "Muse の起動記録がありません" },
    false,
    false,
  ],
] as const)(
  "%sの場合の Runner の操作",
  async (_, control, recorded, expected, observed, terminal, acknowledged) => {
    const task_id = "tsk_aaaaaaaaaaaaaaaa";
    const lease_id = "lse_aaaaaaaaaaaaaaaa";
    const target = "https://muse.ai/thread/owned";
    const request_id = "req-cancel-test";
    const ids = { lease_id, task_id };
    const ref = {
      ...(recorded === "missing-receipt" ? {} : { task_url: target }),
      muse_control_host: "browser",
      runner_request_id: request_id,
      ...(acknowledged ? { cancel_requested: true, cancel_click_acknowledged: true } : {}),
    };
    const row = {
      ...ids,
      kind: "muse",
      request_id,
      status: "held",
      task_status: control ? "cancelled" : "running",
      version: 1,
      input: { kind: "muse", project_id: "sample" },
      external_ref: ref,
      control: control === "task" ? null : control,
    };
    vi.mocked(inspect).mockImplementation(async () => ({
      source: "thread",
      ref:
        recorded === "missing-receipt"
          ? { ...ref }
          : { ...ref, task_url: `https://muse.ai/thread/${recorded}` },
    }));
    const reports: Array<Record<string, unknown>> = [];
    // Hub doesn't retain the report: the local fence must still block a resend.
    const fetch: HubFetch = async (url, init) => {
      const path = new URL(url).pathname;
      let payload: unknown = {};
      if (path.endsWith("/poll")) payload = { owned: [row], queued: [], all_assigned: true };
      else if (path.endsWith("/report")) reports.push(JSON.parse(init.body ?? "{}"));
      else if (path.endsWith(`/leases/${lease_id}`))
        payload = {
          id: lease_id,
          task_id,
          project_id: "sample",
          agent_id: "test-muse",
          host_id: null,
          external_ref: ref,
          status: "active",
        };
      else if (path.endsWith("/projects/sample"))
        payload = { id: "sample", repo: null, config: {} };
      else if (path.endsWith("/agents/test-muse"))
        payload = { id: "test-muse", kind: "muse", config: { control_host: "browser" } };
      return { text: JSON.stringify(payload), ok: true, status: 200 };
    };
    const run = vi.fn(async (request: { args: string[] }) => {
      const [command] = request.args;
      if (observed?.state === "missing_launch_receipt")
        return { stdout: JSON.stringify(observed), stderr: "", exitCode: 1 };
      if (command === "status" && observed)
        return { stdout: JSON.stringify(observed), stderr: "", exitCode: 0 };
      if (command === "cancel" && observed)
        return { stdout: JSON.stringify({ ok: true, clicked: false }), stderr: "", exitCode: 0 };
      if (command === "archive")
        return { stdout: JSON.stringify({ ok: true, archived: true }), stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const runner = createRunner(
      {
        fetch,
        selfHost: async () => ({ host: "fixture" }),
        museControl: { host: "browser", run },
      } as unknown as Caps,
      "https://cancel.test",
      "fixture",
    );
    await runner();
    if (!terminal) await runner();
    const firstStatus = run.mock.calls.find(([request]) => request.args[0] === "status");
    if (firstStatus)
      expect(firstStatus[0].args.includes("--short-profile-lock")).toBe(acknowledged);
    if (observed && "busy_reason" in observed) {
      expect(reports).toHaveLength(0);
      await runner();
      expect(run.mock.calls.map(([request]) => request.args[0])).toEqual(expected);
      expect(run.mock.calls[3]?.[0]).toEqual({
        ...ids,
        args: ["cancel", "--task", target, "--short-profile-lock"],
      });
      expect(reports).toHaveLength(0);
      return;
    }
    expect(run.mock.calls.map(([request]) => request.args[0])).toEqual(expected);
    if (terminal) {
      expect(reports).toEqual([
        expect.objectContaining({ status: "failed", reason: "task_cancelled" }),
      ]);
      return;
    }
    expect(reports).toHaveLength(2);
    if (expected.at(-1) === "archive") {
      expect(reports.map((report) => report.status)).toEqual(["held", "failed"]);
      return;
    }
    expect(reports.every((report) => report.status === "held")).toBe(true);
    if (observed?.state === "missing_launch_receipt") {
      expect(reports.every((report) => String(report.reason).includes("起動記録"))).toBe(true);
      expect(
        reports.every(
          (report) =>
            !report.external_ref ||
            !(report.external_ref as Record<string, unknown>).cancel_requested,
        ),
      ).toBe(true);
    }
    if (control === "cancel" && recorded === "owned" && !observed) {
      expect(run.mock.calls[1]?.[0]).toEqual({ ...ids, args: ["cancel", "--task", target] });
      expect(
        reports.every(
          (report) =>
            report.external_ref &&
            (report.external_ref as Record<string, unknown>).cancel_requested === true,
        ),
      ).toBe(true);
    }
  },
);
