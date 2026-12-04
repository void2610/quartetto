import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  HOST_SWEEP_EVERY_MS,
  ghRepairCommand,
  inUseLeaseIds,
  planGhRepair,
  staleLeaseIds,
  sweepStaleHosts,
} from "../src/host-sweep.js";
import { state } from "../src/state.js";
import { EXECUTOR_CONFIG } from "./fixtures.js";

const A = "lse_aaaaaaaaaaaaaaaa";
const B = "lse_bbbbbbbbbbbbbbbb";

function fakeCaps(listing: string) {
  const scripts: { argv: string[] }[] = [];
  const fetch = (async (url: string) => {
    const body = url.includes("/v1/leases")
      ? { items: [{ id: A }] }
      : url.includes("/v1/executors")
        ? {
            items: [
              {
                id: "m1",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "m1" },
              },
              {
                id: "m5",
                kind: "claude-local",
                enabled: false,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "m5" },
              },
              {
                id: "muse",
                kind: "muse",
                enabled: true,
                config: { ...EXECUTOR_CONFIG.muse, ssh_host: "m1" },
              },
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

describe("閉じた lease の Worker の常駐を片付ける", () => {
  beforeEach(() => {
    state.hostSweptAt = null;
  });

  it("使い回した Worker の常駐 (最初の lease の名前) も使っているものに数える", () => {
    const ids = inUseLeaseIds([
      {
        id: B,
        external_ref: { host_label: `com.void2610.qt-host-${A}`, assigned_from_lease_id: A },
      },
    ]);
    expect([...ids].sort()).toEqual([A, B]);
    const listing = `com.void2610.qt-host-${A}.plist\n`;
    expect(staleLeaseIds(listing, ids)).toEqual([]);
  });

  it("plist の一覧から、動いている lease に無いものだけを拾う", () => {
    const listing = `com.void2610.qt-host-${A}.plist\ncom.void2610.qt-host-${B}.plist\ncom.void2610.other.plist\n`;
    expect(staleLeaseIds(listing, new Set([A]))).toEqual([B]);
  });

  it("使える claude-local の Mac だけを見て、残った常駐を止めて消し、30分は繰り返さない", async () => {
    const { caps, scripts } = fakeCaps(
      `com.void2610.qt-host-${A}.plist\ncom.void2610.qt-host-${B}.plist\n`,
    );
    const out = await sweepStaleHosts(caps, "https://hub", 1_000_000);
    expect(out).toEqual({
      swept: [{ host: "m1", removed: [B] }],
      ghRepaired: [],
      ghBroken: [],
      ghRateLimitedUntil: null,
      staleSessions: { sessions: [], museThreads: [] },
    });
    const removal = scripts.map((s) => s.argv.join(" ")).find((s) => s.includes("bootout")) ?? "";
    expect(removal).toContain(`com.void2610.qt-host-${B}`);
    expect(removal).not.toContain(`com.void2610.qt-host-${A}`);
    expect(scripts.some((s) => s.argv.join(" ").includes("m5"))).toBe(false);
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

  const m1 = { host: "m1", local: true, ok: true };
  const m5 = { host: "m5", local: false, ok: false };

  it("自ホストの生きている認証を、切れている Mac へ入れる組を作る", () => {
    expect(planGhRepair([m1, m5])).toEqual({ src: m1, dst: [m5] });
    expect(planGhRepair([m1, { ...m5, ok: true }])).toBeNull();
    expect(planGhRepair([{ ...m1, ok: false }, m5])).toBeNull();
    // 自ホストが切れていれば、生きている別の Mac から入れる
    expect(
      planGhRepair([
        { ...m1, ok: false },
        { ...m5, ok: true },
      ]),
    ).toEqual({
      src: { ...m5, ok: true },
      dst: [{ ...m1, ok: false }],
    });
  });

  it("トークンはパイプの中だけを通し、受け側は hosts.yml に書く", () => {
    const cmd = ghRepairCommand(m1, m5);
    expect(cmd).toMatch(/^\(.*gh auth token -h github\.com\) \| ssh -o BatchMode=yes 'm5' /);
    expect(cmd).toContain("--with-token --insecure-storage");
  });

  it("見回りで切れている Mac を見つけたら入れ直し、直ったかを確かめ直す", async () => {
    let m5Fixed = false;
    const runs: string[] = [];
    const fetch = (async (url: string) => {
      const body = url.includes("/v1/leases")
        ? { items: [] }
        : {
            items: [
              {
                id: "m1",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "m1" },
              },
              {
                id: "m5",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "m5" },
              },
            ],
          };
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    const caps = {
      fetch,
      selfHost: async () => ({ relayHost: "m1", hostname: "m1server" }),
      processRun: async (argv: string[]) => {
        const line = argv.join(" ");
        runs.push(line);
        if (line.includes("--with-token")) m5Fixed = true;
        const status = line.includes("gh auth status")
          ? argv[0] === "ssh" && !m5Fixed
            ? "GH_NG"
            : "GH_OK"
          : "";
        return { exitCode: 0, stdout: status, stderr: "" };
      },
    } as unknown as Caps;
    const out = await sweepStaleHosts(caps, "https://hub", 5_000_000);
    expect(out.ghRepaired).toEqual(["m5"]);
    expect(out.ghBroken).toEqual([]);
    expect(runs.filter((r) => r.includes("--with-token"))).toHaveLength(1);
  });
});

describe("Linux の実行先の常駐の名前", () => {
  it("systemd の unit の名前 (.service) からも lease を拾う", () => {
    const listing = "com.void2610.qt-host-lse_0123456789abcdef.service\n";
    expect(staleLeaseIds(listing, new Set())).toEqual(["lse_0123456789abcdef"]);
  });
});
