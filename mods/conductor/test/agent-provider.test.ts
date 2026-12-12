import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { fetchLeaseContext } from "../src/exec-tools.js";

const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: {},
  text: JSON.stringify(body),
});

describe("fetchLeaseContext", () => {
  it("エージェント・台・提供先の行から文脈を組み立て、実行先の行は読まない", async () => {
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      if (url.includes("/v1/leases/"))
        return json({
          id: "lse_1",
          executor_id: "claude-api",
          agent_id: "claude-api",
          provider_id: "openrouter",
          host_id: "mac-a",
          project_id: "demo",
          task_id: null,
          external_ref: {},
        });
      if (url.includes("/v1/agents/claude-api"))
        return json({
          id: "claude-api",
          kind: "claude-api",
          abilities: ["coding"],
          config: { cli_path: "claude" },
        });
      if (url.includes("/v1/providers/openrouter"))
        return json({
          id: "openrouter",
          name: "OpenRouter",
          base_url: "https://openrouter.example/anthropic",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
          api_key_file: "openrouter",
          model: "provider/model-x",
          pool_id: null,
          max_concurrency: 1,
        });
      if (url.includes("/v1/hosts/mac-a"))
        return json({
          id: "mac-a",
          start: "relay",
          access_policy: null,
          config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
        });
      if (url.includes("/v1/projects/demo")) return json({ id: "demo", repo: null, config: {} });
      return { ok: false, status: 404, headers: {}, text: "{}" };
    };
    const ctx = await fetchLeaseContext(
      fetch as unknown as Caps["fetch"],
      "https://hub.example",
      "lse_1",
    );
    expect(urls.some((u) => u.includes("/v1/executors/"))).toBe(false);
    expect(ctx.provider).toMatchObject({
      id: "openrouter",
      api_key_file: "openrouter",
      model: "provider/model-x",
    });
    expect(ctx.agent?.id).toBe("claude-api");
    expect(ctx.host?.id).toBe("mac-a");
    expect(ctx.executor.kind).toBe("claude-api");
    expect(ctx.executor.config).toMatchObject({
      ssh_host: "mac-a",
      cli_path: "claude",
      api_key_file: "openrouter",
      base_url: "https://openrouter.example/anthropic",
    });
  });
});
