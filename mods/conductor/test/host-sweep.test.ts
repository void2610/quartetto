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
                id: "mac01",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac01" },
              },
              {
                id: "mac02",
                kind: "claude-local",
                enabled: false,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac02" },
              },
              {
                id: "muse",
                kind: "muse",
                enabled: true,
                config: { ...EXECUTOR_CONFIG.muse, ssh_host: "mac01" },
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
      swept: [{ host: "mac01", removed: [B] }],
      ghRepaired: [],
      ghBroken: [],
      ghRateLimitedUntil: null,
      staleSessions: { sessions: [], museThreads: [] },
    });
    const removal = scripts.map((s) => s.argv.join(" ")).find((s) => s.includes("bootout")) ?? "";
    expect(removal).toContain(`io.quartetto.qt-host-${B}`);
    expect(removal).not.toContain(`io.quartetto.qt-host-${A}`);
    expect(scripts.some((s) => s.argv.join(" ").includes("mac02"))).toBe(false);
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

  const mac01 = { host: "mac01", local: true, ok: true };
  const mac02 = { host: "mac02", local: false, ok: false };

  it("自ホストの生きている認証を、切れている Mac へ入れる組を作る", () => {
    expect(planGhRepair([mac01, mac02])).toEqual({ src: mac01, dst: [mac02] });
    expect(planGhRepair([mac01, { ...mac02, ok: true }])).toBeNull();
    expect(planGhRepair([{ ...mac01, ok: false }, mac02])).toBeNull();
    // 自ホストが切れていれば、生きている別の Mac から入れる
    expect(
      planGhRepair([
        { ...mac01, ok: false },
        { ...mac02, ok: true },
      ]),
    ).toEqual({
      src: { ...mac02, ok: true },
      dst: [{ ...mac01, ok: false }],
    });
  });

  it("トークンはパイプの中だけを通し、受け側は hosts.yml に書く", () => {
    const cmd = ghRepairCommand(mac01, mac02);
    expect(cmd).toMatch(/^\(.*gh auth token -h github\.com\) \| ssh -o BatchMode=yes 'mac02' /);
    expect(cmd).toContain("--with-token --insecure-storage");
  });

  it("見回りで切れている Mac を見つけたら入れ直し、直ったかを確かめ直す", async () => {
    let studioFixed = false;
    const runs: string[] = [];
    const fetch = (async (url: string) => {
      const body = url.includes("/v1/leases")
        ? { items: [] }
        : {
            items: [
              {
                id: "mac01",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac01" },
              },
              {
                id: "mac02",
                kind: "claude-local",
                enabled: true,
                config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac02" },
              },
            ],
          };
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    const caps = {
      fetch,
      selfHost: async () => ({ relayHost: "mac01", hostname: "buildhost" }),
      processRun: async (argv: string[]) => {
        const line = argv.join(" ");
        runs.push(line);
        if (line.includes("--with-token")) studioFixed = true;
        const status = line.includes("gh auth status")
          ? argv[0] === "ssh" && !studioFixed
            ? "GH_NG"
            : "GH_OK"
          : "";
        return { exitCode: 0, stdout: status, stderr: "" };
      },
    } as unknown as Caps;
    const out = await sweepStaleHosts(caps, "https://hub", 5_000_000);
    expect(out.ghRepaired).toEqual(["mac02"]);
    expect(out.ghBroken).toEqual([]);
    expect(runs.filter((r) => r.includes("--with-token"))).toHaveLength(1);
  });
});

describe("Linux の実行先の常駐の名前", () => {
  it("systemd の unit の名前 (.service) からも lease を拾う", () => {
    const listing = "io.quartetto.qt-host-lse_0123456789abcdef.service\n";
    expect(staleLeaseIds(listing, new Set())).toEqual(["lse_0123456789abcdef"]);
  });
});
