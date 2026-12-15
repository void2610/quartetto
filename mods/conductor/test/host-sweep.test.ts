import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  HOST_SWEEP_EVERY_MS,
  claudeLocalHosts,
  ghRepairCommand,
  inUseLeaseIds,
  planGhRepair,
  staleLeaseIds,
  sweepStaleHosts,
} from "../src/host-sweep.js";
import { state } from "../src/state.js";
import { AGENT_CONFIG } from "./fixtures.js";

const A = "lse_aaaaaaaaaaaaaaaa";
const B = "lse_bbbbbbbbbbbbbbbb";

function fakeCaps(listing: string) {
  const scripts: { argv: string[] }[] = [];
  const fetch = (async (url: string) => {
    const body = url.includes("/v1/leases")
      ? { items: [{ id: A }] }
      : url.includes("/v1/hosts")
        ? {
            items: [
              {
                id: "mac-a",
                start: "relay",
                enabled: true,
                labels: ["os:macos", "tool:claude", "reach:ssh"],
                config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-a" },
              },
              {
                id: "mac-b",
                start: "relay",
                enabled: false,
                labels: ["os:macos", "tool:claude", "reach:ssh"],
                config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-b" },
              },
            ],
          }
        : url.includes("/v1/agents")
          ? {
              items: [
                { id: "muse", kind: "muse", enabled: true, config: { control_host: "mac-a" } },
              ],
            }
          : {};
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    selfHost: async () => ({ relayHost: null, hostname: null }),
    processRun: async (argv: string[]) => {
      scripts.push({ argv });
      const script = argv[argv.length - 1] ?? "";
      return { exitCode: 0, stdout: script.startsWith("ls ") ? listing : "", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, scripts };
}

describe("見回る台は台の表から引く", () => {
  it("Claude の入った使える中継の台だけを返す", () => {
    const hosts = {
      items: [
        {
          id: "a",
          start: "relay",
          enabled: true,
          labels: ["tool:claude"],
          config: { ssh_host: "a", platform: "darwin" },
        },
        {
          id: "b",
          start: "relay",
          enabled: true,
          labels: ["tool:unity"],
          config: { ssh_host: "b", platform: "darwin" },
        },
        {
          id: "c",
          start: "relay",
          enabled: false,
          labels: ["tool:claude"],
          config: { ssh_host: "c", platform: "darwin" },
        },
        { id: "cloud", start: "container", enabled: true, labels: ["tool:claude"], config: {} },
      ],
    };
    expect(claudeLocalHosts(hosts)).toEqual(["a"]);
  });
});

describe("閉じた lease の Worker の常駐を片付ける", () => {
  beforeEach(() => {
    state.hostSweptAt = null;
  });

  it("使い回した Worker の常駐 (最初の lease の名前) も使っているものに数える", () => {
    const ids = inUseLeaseIds([
      {
        id: B,
        external_ref: { host_label: `io.quartetto.qt-host-${A}`, assigned_from_lease_id: A },
      },
    ]);
    expect([...ids].sort()).toEqual([A, B]);
    const listing = `io.quartetto.qt-host-${A}.plist\n`;
    expect(staleLeaseIds(listing, ids)).toEqual([]);
  });

  it("plist の一覧から、動いている lease に無いものだけを拾う", () => {
    const listing = `io.quartetto.qt-host-${A}.plist\nio.quartetto.qt-host-${B}.plist\nio.quartetto.other.plist\n`;
    expect(staleLeaseIds(listing, new Set([A]))).toEqual([B]);
  });

  it("使える claude-local の Mac だけを見て、残った常駐を止めて消し、30分は繰り返さない", async () => {
    const { caps, scripts } = fakeCaps(
      `io.quartetto.qt-host-${A}.plist\nio.quartetto.qt-host-${B}.plist\n`,
    );
    const out = await sweepStaleHosts(caps, "https://hub", 1_000_000);
    expect(out).toEqual({
      swept: [{ host: "mac-a", removed: [B] }],
      ghRepaired: [],
      ghBroken: [],
      ghRateLimitedUntil: null,
      staleSessions: { sessions: [], museThreads: [] },
    });
    const removal = scripts.map((s) => s.argv.join(" ")).find((s) => s.includes("bootout")) ?? "";
    expect(removal).toContain(`io.quartetto.qt-host-${B}`);
    expect(removal).not.toContain(`io.quartetto.qt-host-${A}`);
    expect(scripts.some((s) => s.argv.join(" ").includes("mac-b"))).toBe(false);
    const again = await sweepStaleHosts(caps, "https://hub", 1_000_000 + HOST_SWEEP_EVERY_MS - 1);
    expect(again).toEqual({
      swept: [],
      ghRepaired: [],
      ghBroken: [],
      ghRateLimitedUntil: null,
      staleSessions: { sessions: [], museThreads: [] },
    });
  });
});

describe("各 Mac の GitHub の認証を確かめて入れ直す", () => {
  beforeEach(() => {
    state.hostSweptAt = null;
  });

  const hostA = { host: "mac-a", local: true, ok: true };
  const hostB = { host: "mac-b", local: false, ok: false };

  it("自ホストの生きている認証を、切れている Mac へ入れる組を作る", () => {
    expect(planGhRepair([hostA, hostB])).toEqual({ src: hostA, dst: [hostB] });
    expect(planGhRepair([hostA, { ...hostB, ok: true }])).toBeNull();
    expect(planGhRepair([{ ...hostA, ok: false }, hostB])).toBeNull();
    // 自ホストが切れていれば、生きている別の Mac から入れる
    expect(
      planGhRepair([
        { ...hostA, ok: false },
        { ...hostB, ok: true },
      ]),
    ).toEqual({
      src: { ...hostB, ok: true },
      dst: [{ ...hostA, ok: false }],
    });
  });

  it("トークンはパイプの中だけを通し、受け側は hosts.yml に書く", () => {
    const cmd = ghRepairCommand(hostA, hostB);
    expect(cmd).toMatch(/^\(.*gh auth token -h github\.com\) \| ssh -o BatchMode=yes 'mac-b' /);
    expect(cmd).toContain("--with-token --insecure-storage");
  });

  it.each([
    { hosts: undefined, repair: false },
    { hosts: ["mac-a"], repair: false },
    { hosts: ["mac-b"], repair: false },
    { hosts: ["mac-a", "mac-b"], repair: true },
  ])("GitHub の認証共有は送受信の両方を指定したときだけ行う $hosts", async ({ hosts, repair }) => {
    state.operations = { repository: "sample-team/quartetto", github_auth_hosts: hosts };
    let macBFixed = false;
    const runs: string[] = [];
    const fetch = (async (url: string) => {
      const body = url.includes("/v1/leases")
        ? { items: [] }
        : {
            items: [
              {
                id: "mac-a",
                start: "relay",
                labels: ["tool:claude"],
                enabled: true,
                config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-a" },
              },
              {
                id: "mac-b",
                start: "relay",
                labels: ["tool:claude"],
                enabled: true,
                config: { ...AGENT_CONFIG["claude-local"], ssh_host: "mac-b" },
              },
            ],
          };
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    const caps = {
      fetch,
      selfHost: async () => ({ relayHost: "mac-a", hostname: "mac-a-server" }),
      processRun: async (argv: string[]) => {
        const line = argv.join(" ");
        runs.push(line);
        if (line.includes("--with-token")) macBFixed = true;
        const status = line.includes("gh auth status")
          ? argv[0] === "ssh" && !macBFixed
            ? "GH_NG"
            : "GH_OK"
          : "";
        return { exitCode: 0, stdout: status, stderr: "" };
      },
    } as unknown as Caps;
    const out = await sweepStaleHosts(caps, "https://hub", 5_000_000);
    expect(out.ghRepaired).toEqual(repair ? ["mac-b"] : []);
    expect(out.ghBroken).toEqual(repair ? [] : ["mac-b"]);
    expect(runs.filter((r) => r.includes("--with-token"))).toHaveLength(repair ? 1 : 0);
    expect(runs.filter((r) => r.includes("gh auth token"))).toHaveLength(repair ? 1 : 0);
  });
});

describe("Linux のエージェントの常駐の名前", () => {
  it("systemd の unit の名前 (.service) からも lease を拾う", () => {
    const listing = "io.quartetto.qt-host-lse_0123456789abcdef.service\n";
    expect(staleLeaseIds(listing, new Set())).toEqual(["lse_0123456789abcdef"]);
  });
});
