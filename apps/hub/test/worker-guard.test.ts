import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import { afterEach, expect, it } from "vitest";
import { call, env, input, runner, withRunner } from "./runner-fixture.js";

const reason = "契約に含まれる機能の動作確認";
const brief = { goal: input.goal, acceptance: input.acceptance };
const usage = async (resets_at: string | null = null) => {
  const result = await call(
    `pools/${CLAUDE_USAGE_POOL_ID}`,
    {
      capacity: null,
      paused_until: null,
      description: "テスト",
      usage: {
        windows: [{ kind: "five_hour", percent_used: 87, resets_at }],
        level: "save",
        measured_at: new Date().toISOString(),
      },
    },
    "hub",
    "PUT",
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
};
async function dispatch(start: Record<string, unknown>, agent_id?: string) {
  const task_id = (await call("tasks", { project_id: input.project_id, title: "起動の判定" })).body
    .id;
  return call("starts/dispatch", { project_id: input.project_id, task_id, start, agent_id });
}
async function release(lease: { id: string; external_ref: { runner_request_id: string } }) {
  const result = await call(`starts/${lease.external_ref.runner_request_id}/control`, {
    lease_id: lease.id,
    action: "cancel",
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
}
afterEach(async () => {
  await env.DB.batch([
    env.DB.prepare("UPDATE pools SET usage=NULL WHERE id=?").bind(CLAUDE_USAGE_POOL_ID),
    env.DB.prepare("DELETE FROM console_messages WHERE source='chat'"),
  ]);
});

it.each([
  ["codex", { acceptance: ["PR を出す"] }, "brief_conflict"],
  ["claude", { claude_reason: " " }, "reason_required"],
] as const)(
  "起動権の応答が不正なら %s の実行前に Runner でも止める",
  async (kind, claimInput, expected) => {
    await withRunner(
      { ...input, request_id: `guard-${kind}`, kind, claude_reason: reason },
      async ({ faults, poll, submit, status }) => {
        faults.claimInput = claimInput;
        await submit();
        await poll();
        const row = await status();
        expect(row).toMatchObject({ status: "failed", reason: expected });
        expect((await call(`leases/${row.lease_id}`)).body.status).toBe("released");
      },
    );
  },
  30000,
);

it("CLI と Conductor の両方で、ブランチ方針を重ねた指示書は予約前に断る", async () => {
  const acceptance = ["PR を出す"];
  expect(
    (await call("starts", { ...input, request_id: "conflict", acceptance }, "dot")).status,
  ).toBe(400);
  expect((await dispatch({ ...brief, acceptance }, "codex")).status).toBe(400);
  expect(
    (await env.DB.prepare("SELECT count(*) AS n FROM worker_starts WHERE status='queued'").first())
      ?.n,
  ).toBe(0);
});

it("共有契約の理由は Agent の ID が違っても必要で、自動割り当ては共有契約を使わない", async () => {
  const cli = await call("starts", { ...input, request_id: "no-reason", kind: "claude" }, "dot");
  expect(cli.body.error.details.rule).toBe("G-17");
  await usage();
  const prior = await env.DB.prepare("SELECT agent_id FROM primary_agent WHERE singleton=1").first<{
    agent_id: string;
  }>();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO primary_agent(singleton,agent_id) VALUES(1,'codex')",
  ).run();
  await env.DB.prepare("UPDATE agents SET pool_id=? WHERE id='codex'")
    .bind(CLAUDE_USAGE_POOL_ID)
    .run();
  try {
    const denied = await dispatch({ ...brief, claude_reason: reason }, "codex");
    expect(denied.body.error.details.rule).toBe("G-15");
    const recommendations = await call("candidates?project_id=quartetto&runner=true");
    expect(recommendations.body.recommended_agent_id).toBeTruthy();
    expect(["claude", "codex"]).not.toContain(recommendations.body.recommended_agent_id);
    const automatic = await dispatch(brief);
    expect(automatic.body.agent_id).toBe(recommendations.body.recommended_agent_id);
    expect(automatic.status).toBe(201);
    expect(["claude", "codex"]).not.toContain(automatic.body.agent_id);
    await release(automatic.body);
    const history = await env.DB.prepare(
      "SELECT payload FROM events WHERE type='conductor.guard_denied' ORDER BY seq DESC LIMIT 1",
    ).first<{ payload: string }>();
    expect(JSON.parse(history?.payload ?? "{}")).toEqual({ rule: "G-15" });
  } finally {
    await env.DB.prepare("UPDATE agents SET pool_id=NULL WHERE id='codex'").run();
    if (prior)
      await env.DB.prepare("UPDATE primary_agent SET agent_id=? WHERE singleton=1")
        .bind(prior.agent_id)
        .run();
    else await env.DB.prepare("DELETE FROM primary_agent").run();
  }
});

it("人間の一時許可は使用量だけに適用し、理由は省略できない", async () => {
  await usage();
  const command = "Claude で進めてください";
  await call("conductor/session/output", { text: command });
  await call("conductor/session/input", { source: "chat", text: `[qt-wake] #1 ${command}` });
  expect((await call("conductor/grants/usage")).body.until).toBeNull();
  expect(
    (await dispatch({ ...brief, claude_reason: reason }, "claude")).body.error.details.rule,
  ).toBe("G-15");
  expect((await call("conductor/session/input", { source: "chat", text: command })).status).toBe(
    201,
  );
  expect((await call("conductor/grants/usage")).body.until).toBeGreaterThan(Date.now());
  expect(
    (await dispatch({ ...brief, claude_reason: "  " }, "claude")).body.error.details.rule,
  ).toBe("G-17");
  const allowed = await dispatch({ ...brief, claude_reason: reason }, "claude");
  expect(allowed.status).toBe(201);
  await release(allowed.body);
  const api = await dispatch(brief, "claude-api");
  expect(api.status).toBe(201);
  await release(api.body);
});

it("起動の直前に使用量を再確認し、制限を超えた予約を解放する", async () => {
  const lease = await dispatch({ ...brief, claude_reason: reason }, "claude");
  expect(lease.status).toBe(201);
  const key = lease.body.external_ref.runner_request_id;
  await usage();
  const claim = await call(`${runner}${key}/claim?kinds=claude`, {}, "relay");
  expect(claim.body).toEqual({ start: null });
  expect((await call(`starts/${key}`)).body).toMatchObject({
    status: "failed",
    reason: "usage_restricted",
  });
  expect((await call(`leases/${lease.body.id}`)).body.status).toBe("released");
  await usage("2020-01-01T00:00:00Z");
  const retry = await dispatch({ ...brief, claude_reason: reason }, "claude");
  expect(retry.status).toBe(201);
  await release(retry.body);
});

it("Hub は Console から指示された PR だけを許可し、履歴の本文は返さない", async () => {
  await call("conductor/session/input", {
    source: "chat",
    text: "team/project#45 をマージしてください",
  });
  const result = await call("conductor/grants/merge");
  expect(result.body).toEqual({
    prs: [{ repo: "team/project", number: 45, until: expect.any(Number) }],
    unresolvedUntil: null,
  });
  expect((await call("conductor/grants/merge", undefined, "dot")).status).toBe(401);
});
