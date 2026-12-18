import { WORKER_PROFILES } from "@quartetto/core/pure/agent-catalog";
import type { AgentAdapter, LeaseWithContext } from "@quartetto/core/pure/worker";
import type { WorkerKind } from "@quartetto/core/pure/worker-profile";
import { expect, it, vi } from "vitest";
import { InstructionRejected } from "../src/adapters/instruction-error.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { runExecTool } from "../src/exec-tools.js";
import {
  deliverInstruction,
  sealInstructions,
  submitInstruction,
} from "../src/worker-instructions.js";

import { observeRun } from "../src/worker-runtime.js";

const hub = "https://hub.example.org";
const task_id = "tsk_0000000000000001";
const text = "追加の条件";
const request_id = "tool-1";
const json = (value: unknown) => ({ ok: true, status: 200, text: JSON.stringify(value) });

function setup(kind: WorkerKind, runner = false) {
  const id = `lse_${kind}`;
  const external_ref = runner ? { runner_request_id: "from-dot", run_dir: "/old" } : {};
  const ctx: LeaseWithContext = {
    lease: { id, task_id, external_ref, instruction_pending: 1, instruction_revision: 1 },
    worker: { kind, id: "agent", config: {}, capabilities: [] },
    project: { id: "test", repo: null, config: {} },
  };
  const send = vi.fn().mockResolvedValue(undefined);
  const status = vi.fn().mockResolvedValue({ state: "working" });
  const adapter = { kind, send, status } as unknown as AgentAdapter;
  const input = {
    task_id,
    lease_id: id,
    text,
    request_id,
    timing: runner ? "after_turn" : WORKER_PROFILES[kind].send,
  };
  let state = "queued";
  const calls: { path: string; data: Record<string, unknown> }[] = [];
  let failResult = false;
  const fetch: HubFetch = async (url, init) => {
    const path = new URL(url).pathname;
    const data = JSON.parse(init.body ?? "{}");
    calls.push({ path, data });
    if (path.endsWith("/claim")) {
      if (state !== "queued") return json({ item: null });
      state = "sending";
      return json({
        item: { ...input, state, delivery_id: "one" },
        ...(new URL(url).searchParams.has("receipts") ? { receipts: [] } : {}),
      });
    }
    if (path.endsWith("/result")) {
      state = data.state;
      if (failResult) {
        failResult = false;
        throw new Error("接続切れ");
      }
      return json({ ...input, state, detail: data.detail });
    }
    if (path.endsWith("/instructions"))
      return init.method === "POST"
        ? json({ ...input, state })
        : json({ items: [{ ...input, state }] });
    if (path.endsWith("/from-dot")) return json({ lease_id: id, task_id, status: "running" });
    if (path.endsWith(`/${id}`)) return json({ ...ctx.lease, activity_text: "テスト中" });
    if (path.endsWith("/events") || path.endsWith("/seal")) return json({ ok: true });
    throw new Error(path);
  };
  return {
    ctx,
    caps: { fetch } as Caps,
    adapter,
    send,
    status,
    calls,
    loseResult: () => {
      failResult = true;
    },
  };
}

it.each(Object.keys(WORKER_PROFILES) as WorkerKind[])(
  "%s は同じ作業の進捗を読み、入力可能な時点で一度だけ送る",
  async (kind) => {
    const { caps, ctx, adapter, send, loseResult, calls } = setup(kind);
    loseResult();
    const submit = () => submitInstruction(caps, hub, ctx, adapter, text, request_id);
    const first = await submit();
    if (WORKER_PROFILES[kind].send === "after_turn") {
      expect(first.state).toBe("queued");
      expect(send).not.toHaveBeenCalled();
      expect(await deliverInstruction(caps, hub, ctx, adapter, { state: "working" })).toBeNull();
      expect(
        await deliverInstruction(caps, hub, ctx, adapter, { state: "finished" }),
      ).toMatchObject({ state: "delivered" });
    } else expect(first.state).toBe("delivered");
    expect((await submit()).state).toBe("delivered");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(ctx, text);
    expect(calls.filter((x) => x.path.endsWith("/result"))).toHaveLength(2);
    await sealInstructions(caps.fetch, hub, ctx.lease);
    expect(calls.at(-1)?.data).toMatchObject({ task_id, revision: 1 });
  },
);

it("承認待ちを通常の指示で解決せず、送信前の拒否と送信結果の不明を分ける", async () => {
  const a = setup("muse");
  expect(
    await deliverInstruction(a.caps, hub, a.ctx, a.adapter, {
      state: "needs_input",
      approval_waiting: true,
    }),
  ).toBeNull();
  expect(a.calls).toHaveLength(0);
  a.send.mockRejectedValue(new Error("非公開の出力"));
  const unknown = await deliverInstruction(a.caps, hub, a.ctx, a.adapter, { state: "working" });
  expect(unknown?.state).toBe("unknown");
  expect(JSON.stringify(a.calls)).not.toContain("非公開の出力");
  const b = setup("codex");
  b.send.mockRejectedValue(new InstructionRejected("会話 ID がありません"));
  expect(
    await deliverInstruction(b.caps, hub, b.ctx, b.adapter, { state: "finished" }),
  ).toMatchObject({ state: "failed", detail: "会話 ID がありません" });
});
it("Runner が担当する作業は Conductor からの依頼と進捗確認だけを行う", async () => {
  const { caps, ctx, calls } = setup("codex", true);
  const args = { lease_id: ctx.lease.id };
  expect(await runExecTool(caps, hub, "qt_exec_send", { ...args, text }, request_id)).toMatchObject(
    { ok: true, instruction: { state: "queued", timing: "after_turn" } },
  );
  expect(calls.at(-1)?.data).toEqual({ request_id, text, task_id });
  expect(await runExecTool(caps, hub, "qt_exec_status", args)).toMatchObject({
    state: "working",
    note: "テスト中",
    instructions: [{ request_id, state: "queued" }],
  });
  expect(calls.some((x) => x.path.endsWith("/claim"))).toBe(false);
});

it("Runner は動作中の入力に対応した会話にだけ、終了を待たずに渡す", async () => {
  const live = setup("claude-api", true);
  live.ctx.lease.external_ref = {
    ...live.ctx.lease.external_ref,
    run_dir: "/run",
    live_input: true,
  };
  const run = await observeRun(live.caps, hub, live.ctx, live.adapter, { running: true });
  expect(run?.instruction?.state).toBe("delivered");
  expect(live.calls.map(({ data }) => data.runner_request_id)).toEqual(["from-dot", "from-dot"]);
  expect(live.send).toHaveBeenCalledOnce();
  const old = setup("claude-api", true);
  old.ctx.lease.external_ref = { ...old.ctx.lease.external_ref, run_dir: "/run" };
  await observeRun(old.caps, hub, old.ctx, old.adapter, { running: true });
  old.status.mockResolvedValue({ state: "finished" });
  await observeRun(old.caps, hub, old.ctx, old.adapter, { running: true });
  expect(old.calls).toHaveLength(0);
  await observeRun(old.caps, hub, old.ctx, old.adapter, { running: false });
  expect(old.send).toHaveBeenCalledOnce();
});

it("古い見回りと取り消し処理からは、キューの指示を取得しない", async () => {
  const { caps, ctx, adapter, calls } = setup("muse");
  expect(await observeRun(caps, hub, ctx, adapter, { stale: () => true })).toBeNull();
  await observeRun(caps, hub, ctx, adapter, { cancelled: true });
  expect(calls).toHaveLength(0);
});

it.each(["approve", "deny"])(
  "Conductor は確認した Muse の項目だけに %s を返せる",
  async (choice) => {
    const id = "lse_1111111111111111";
    const ref = {
      runner_request_id: "from-dot",
      task_url: "https://muse.ai/thread/one",
      muse_control_host: "control",
    };
    const lease = {
      id,
      task_id,
      status: "active",
      external_ref: ref,
      project_id: "demo",
      host_id: "host",
      agent_id: "muse",
      instruction_revision: 1,
    };
    const result = {
      state: "needs_input",
      approval_waiting: true,
      permission_request: "確認内容",
      permission_digest: "a".repeat(64),
    };
    const start = {
      kind: "muse",
      status: "held",
      version: 2,
      lease_id: id,
      task_id,
      result,
      external_ref: ref,
    };
    let control = "control";
    const fetch: HubFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith(`/${id}`)) return json(lease);
      if (path.endsWith("/from-dot")) return json(start);
      if (path.endsWith("/instructions")) return json({ items: [] });
      if (path.includes("/hosts/"))
        return json({ id: path.split("/").at(-1), config: { ssh_host: "control" } });
      if (path.endsWith("/agents/muse"))
        return json({ id: "muse", kind: "muse", config: { control_host: control } });
      if (path.endsWith(`/${task_id}`)) return json({ id: task_id, status: "in_progress" });
      if (path.endsWith("/projects/demo")) return json({ id: "demo", repo: null, config: {} });
      if (path.endsWith("/events")) return json({});
      throw new Error(path);
    };
    const processRun = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: '{"ok":true}', stderr: "" });
    const caps = {
      fetch,
      processRun,
      selfHost: async () => ({ relayHost: "control", hostname: "control" }),
    } as unknown as Caps;
    const send = (permission_id?: string) =>
      runExecTool(caps, hub, "qt_exec_send", {
        lease_id: id,
        [choice]: true,
        ...(permission_id ? { permission_id } : {}),
      });
    const read = await runExecTool(caps, hub, "qt_exec_status", { lease_id: id });
    expect(read).toMatchObject({
      approval_waiting: true,
      permission_request: "確認内容",
      permission_id: `${id}-2`,
    });
    expect(JSON.stringify(read)).not.toContain(result.permission_digest);
    expect(await send()).toMatchObject({ error: { code: "stale_base" } });
    expect(await send(`${id}-1`)).toMatchObject({ error: { code: "stale_base" } });
    control = "other";
    expect(await send(`${id}-2`)).toMatchObject({ error: { code: "lease_owner" } });
    expect(processRun).not.toHaveBeenCalled();
    control = "control";
    expect(await send(`${id}-2`)).toMatchObject({ ok: true });
    expect(processRun).toHaveBeenCalledOnce();
    expect(processRun.mock.calls[0]?.[0]).toEqual([
      "qt-muse",
      "decision",
      "--choice",
      choice,
      "--task",
      ref.task_url,
      "--card",
      result.permission_digest,
      "--lease-id",
      id,
      "--task-id",
      task_id,
    ]);
  },
);

it.each(["delivered", "delivered_after_turn"] as const)(
  "ACP の結果 %s をHubに一度だけ反映し、受領の再送で本文を送らない",
  async (outcome) => {
    const a = setup("antigravity", true);
    a.ctx.lease.external_ref = { ...a.ctx.lease.external_ref, live_input: true };
    const send = vi.fn().mockResolvedValue(outcome);
    a.adapter.delivery = { send, receipt: vi.fn() };
    a.loseResult();
    await deliverInstruction(a.caps, hub, a.ctx, a.adapter, { state: "working" });
    const results = a.calls.filter(({ path }) => path.endsWith("/result")).map(({ data }) => data);
    expect(results).toHaveLength(2);
    const expected = outcome === "delivered_after_turn" ? "after_turn" : undefined;
    expect(results.map(({ timing }) => timing)).toEqual([expected, expected]);
    expect(send).toHaveBeenCalledExactlyOnceWith(a.ctx, text, "one");
  },
);
