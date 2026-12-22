import { AGENT_CATALOG } from "@quartetto/core/pure/agent-catalog";
import { afterEach, expect, it } from "vitest";
import { call, env, input, runner, withRunner } from "./runner-fixture.js";

import { startOnMcp } from "./mcp-fixture.js";

const CLAUDE_USAGE_POOL_ID = AGENT_CATALOG.claude.usage.poolId;

const usage = async (resets_at: string | null = null) => {
  const result = await call(
    `pools/${CLAUDE_USAGE_POOL_ID}`,
    {
      capacity: null,
      paused_until: null,
      description: "テスト",
      usage: {
        windows: [{ kind: "five_hour", percent_used: 100, resets_at }],
        level: "stop",
        measured_at: new Date().toISOString(),
      },
    },
    "hub",
    "PUT",
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
};

afterEach(async () => {
  await env.DB.prepare("UPDATE pools SET usage=NULL WHERE id=?").bind(CLAUDE_USAGE_POOL_ID).run();
});

it.each(["codex", "claude"])(
  "起動権の応答でブランチ方針が重複したら %s の実行前に止める",
  async (kind) => {
    await withRunner(
      { ...input, request_id: `guard-${kind}`, kind },
      async ({ faults, poll, submit, status }) => {
        faults.claimInput = { acceptance: ["PR を出す"] };
        await submit();
        await poll();
        const row = await status();
        expect(row).toMatchObject({ status: "failed", reason: "brief_conflict" });
        expect((await call(`leases/${row.lease_id}`)).body.status).toBe("released");
      },
    );
  },
  30000,
);

it("割り当て直前の使用上限を確認し、リセット後に同じ依頼を取得する", async () => {
  await usage();
  await env.DB.prepare("UPDATE agents SET pool_id=? WHERE id='claude'")
    .bind(CLAUDE_USAGE_POOL_ID)
    .run();
  const job = await startOnMcp(env, { ...input, request_id: "usage", kind: "claude" });
  const claim = () => call(`${runner}${job.key}/claim?kinds=claude`, {}, "relay");
  expect((await claim()).body).toEqual({ start: null });
  expect((await call(`starts/${job.key}`)).body).toMatchObject({
    status: "queued",
    reason: "usage_exhausted",
    lease_id: null,
  });
  await usage("2020-01-01T00:00:00Z");
  expect((await claim()).body.start).toMatchObject({ status: "starting", kind: "claude" });
});
