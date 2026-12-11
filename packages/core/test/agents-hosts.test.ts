import { describe, expect, it } from "vitest";
import { agentFitHostIds, agentFitsHost, agentMissingLabels } from "../src/pure/agents-hosts.js";

// 組める台の計算 (docs/design/agents-hosts.md)。台の名前は mac-a・mac-b・win-a とクラウド
const hosts = [
  {
    id: "mac-a",
    labels: ["os:macos", "tool:claude", "tool:unity", "reach:ssh"],
    config: { ssh_host: "mac-a" },
  },
  {
    id: "mac-b",
    labels: ["os:macos", "tool:claude", "tool:unity", "tool:xcode", "reach:ssh"],
    config: { ssh_host: "ssh://user@mac-b:22" },
  },
  {
    id: "win-a",
    labels: ["os:windows", "os:linux", "tool:claude", "tool:unity", "reach:ssh"],
    config: { ssh_host: "win-a" },
  },
  { id: "cloud", labels: ["os:linux", "tool:claude"], config: { environment_id: "env_x" } },
];

describe("agentFitsHost / agentFitHostIds", () => {
  it("claude (tool:claude) はクラウドを含め全部の台に組める", () => {
    const agent = { kind: "claude", needs: ["tool:claude"], config: {} };
    expect(agentFitHostIds(agent, hosts)).toEqual(["mac-a", "mac-b", "win-a", "cloud"]);
    for (const host of hosts) expect(agentFitsHost(agent, host)).toBe(true);
  });

  it("中継で入ることが要るエージェントはクラウドに組めない", () => {
    const agent = { kind: "muse", needs: ["reach:ssh"], config: { control_host: "mac-a" } };
    expect(agentFitHostIds(agent, hosts)).toEqual(["mac-a", "mac-b", "win-a"]);
    const api = { kind: "claude-api", needs: ["tool:claude", "reach:ssh"], config: {} };
    expect(agentFitHostIds(api, hosts)).toEqual(["mac-a", "mac-b", "win-a"]);
  });

  it("要る物が台に無ければ組めない", () => {
    const agent = { kind: "claude", needs: ["tool:xcode"], config: {} };
    expect(agentFitHostIds(agent, hosts)).toEqual(["mac-b"]);
    expect(agentFitsHost({ needs: ["tool:unreal"] }, hosts[0] as (typeof hosts)[number])).toBe(
      false,
    );
  });

  it("Conductor は中継の台だけに組める (台の id と ssh_host のどちらの書き方でも)", () => {
    expect(
      agentFitHostIds(
        { kind: "conductor", needs: ["tool:claude"], config: { relay_host: "mac-a" } },
        hosts,
      ),
    ).toEqual(["mac-a"]);
    expect(
      agentFitHostIds(
        { kind: "conductor", needs: ["tool:claude"], config: { relay_host: "mac-b" } },
        hosts,
      ),
    ).toEqual(["mac-b"]);
    expect(
      agentFitHostIds({ kind: "conductor", needs: ["tool:claude"], config: {} }, hosts),
    ).toEqual([]);
  });
  it("足りないものは、台が出していない要るものだけを出す", () => {
    const api = { needs: ["tool:claude", "reach:ssh", "key:anthropic-api"] };
    expect(agentMissingLabels(api, hosts[0] as (typeof hosts)[number])).toEqual([
      "key:anthropic-api",
    ]);
    expect(agentMissingLabels(api, hosts[3] as (typeof hosts)[number])).toEqual([
      "reach:ssh",
      "key:anthropic-api",
    ]);
    expect(agentMissingLabels({ needs: ["tool"] }, hosts[0] as (typeof hosts)[number])).toEqual([]);
  });
});
