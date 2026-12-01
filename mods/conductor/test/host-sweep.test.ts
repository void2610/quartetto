import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { HOST_SWEEP_EVERY_MS, staleLeaseIds, sweepStaleHosts } from "../src/host-sweep.js";
import { state } from "../src/state.js";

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
              { id: "mac01", kind: "claude-local", enabled: true, config: { ssh_host: "mac01" } },
              { id: "mac02", kind: "claude-local", enabled: false, config: { ssh_host: "mac02" } },
              { id: "muse", kind: "muse", enabled: true, config: { ssh_host: "mac01" } },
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

  it("plist の一覧から、動いている lease に無いものだけを拾う", () => {
    const listing = `io.quartetto.qt-host-${A}.plist\nio.quartetto.qt-host-${B}.plist\nio.quartetto.other.plist\n`;
    expect(staleLeaseIds(listing, new Set([A]))).toEqual([B]);
  });

  it("使える claude-local の Mac だけを見て、残った常駐を止めて消し、30分は繰り返さない", async () => {
    const { caps, scripts } = fakeCaps(
      `io.quartetto.qt-host-${A}.plist\nio.quartetto.qt-host-${B}.plist\n`,
    );
    const out = await sweepStaleHosts(caps, "https://hub", 1_000_000);
    expect(out).toEqual([{ host: "mac01", removed: [B] }]);
    const removal = scripts.map((s) => s.argv.join(" ")).find((s) => s.includes("bootout")) ?? "";
    expect(removal).toContain(`io.quartetto.qt-host-${B}`);
    expect(removal).not.toContain(`io.quartetto.qt-host-${A}`);
    expect(scripts.some((s) => s.argv.join(" ").includes("mac02"))).toBe(false);
    const again = await sweepStaleHosts(caps, "https://hub", 1_000_000 + HOST_SWEEP_EVERY_MS - 1);
    expect(again).toEqual([]);
  });
});
