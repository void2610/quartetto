import { expect, it } from "vitest";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, input } from "./runner-fixture.js";

it("依頼を実行できない端末の問い合わせでは、待ちの理由を書き換えない", async () => {
  const hosts = env.START_RUNNER_HOST;
  env.START_RUNNER_HOST = "mac-a,other";
  const agent = (enabled: number) =>
    env.DB.prepare("UPDATE agents SET enabled=? WHERE id='codex'").bind(enabled).run();
  try {
    const host = await call(
      "hosts/other",
      {
        name: "Other",
        start: "relay",
        max_concurrency: null,
        one_lease_per_project: true,
        access_policy: null,
        config: { ssh_host: "other", platform: "darwin", repo_root: "~/src" },
        enabled: true,
        sort_order: 20,
      },
      "hub",
      "PUT",
    );
    expect(host.status).toBe(200);
    const { key } = await startOnMcp(env, { ...input, request_id: "reason-host", kind: "codex" });
    const claim = (host: string, token: string) =>
      call(`runner/${host}/${key}/claim?kinds=codex`, {}, token);
    const reason = async () => (await call(`starts/${key}`)).body.reason;

    await agent(0);
    expect((await claim("mac-a", "relay")).body.start).toBeNull();
    expect(await reason()).toBe("agent_disabled");
    expect((await claim("other", "other")).body.start).toBeNull();
    expect(await reason()).toBe("agent_disabled");

    await agent(1);
    expect((await claim("other", "other")).body.start).toBeNull();
    expect(await reason()).toBe("agent_disabled");
    expect((await claim("mac-a", "relay")).body.start).toMatchObject({ status: "starting" });
  } finally {
    env.START_RUNNER_HOST = hosts;
    await agent(1);
  }
});
