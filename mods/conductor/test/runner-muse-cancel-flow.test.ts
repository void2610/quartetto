import { expect, it, vi } from "vitest";
import { inspect } from "../runner/ownership.js";
import { createRunner } from "../runner/runner.js";
import type { Caps, HubFetch } from "../src/caps.js";

vi.mock("../runner/ownership.js", () => ({ inspect: vi.fn() }));
vi.mock("../runner/outbox.js", () => ({
  openOutbox: () => ({ close() {}, has: () => false, pending: () => null, reconcile() {} }),
}));

it.each([
  ["明示した停止", "cancel", "owned", ["status", "cancel", "status"]],
  ["停止指定なし", null, "owned", ["status", "status"]],
  ["会話の照合に失敗", "cancel", "other", []],
] as const)("%sの場合の Runner の操作", async (_, control, recorded, expected) => {
  const task_id = "tsk_aaaaaaaaaaaaaaaa";
  const lease_id = "lse_aaaaaaaaaaaaaaaa";
  const target = "https://muse.ai/thread/owned";
  const request_id = "req-cancel-test";
  const ids = { lease_id, task_id };
  const ref = { task_url: target, muse_control_host: "browser", runner_request_id: request_id };
  const row = {
    ...ids,
    kind: "muse",
    request_id,
    status: "held",
    task_status: control ? "cancelled" : "running",
    version: 1,
    input: { kind: "muse", project_id: "sample" },
    external_ref: ref,
    control,
  };
  vi.mocked(inspect).mockImplementation(async () => ({
    source: "thread",
    ref: { ...ref, task_url: `https://muse.ai/thread/${recorded}` },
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
    else if (path.endsWith("/projects/sample")) payload = { id: "sample", repo: null, config: {} };
    else if (path.endsWith("/agents/test-muse"))
      payload = { id: "test-muse", kind: "muse", config: { control_host: "browser" } };
    return { text: JSON.stringify(payload), ok: true, status: 200 };
  };
  const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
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
  await runner();
  expect(run.mock.calls.map(([request]) => request.args[0])).toEqual(expected);
  expect(reports).toHaveLength(2);
  expect(reports.every((report) => report.status === "held")).toBe(true);
  if (control === "cancel" && recorded === "owned") {
    expect(run.mock.calls[1]?.[0]).toEqual({ ...ids, args: ["cancel", "--task", target] });
    expect(
      reports.every(
        (report) =>
          report.external_ref &&
          (report.external_ref as Record<string, unknown>).cancel_requested === true,
      ),
    ).toBe(true);
  }
});
