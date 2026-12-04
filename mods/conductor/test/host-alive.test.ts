import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { HOST_ALIVE_EVERY_MS, checkHostsAlive } from "../src/host-alive.js";
import { state } from "../src/state.js";

const executors = [
  { id: "win01", kind: "claude-local", enabled: true, config: { ssh_host: "win01" } },
  { id: "mac02", kind: "claude-local", enabled: false, config: { ssh_host: "mac02" } },
  { id: "mac01", kind: "claude-local", enabled: true, config: { ssh_host: "mac01" } },
];

function fakeCaps(up: { win01: boolean }) {
  const probed: string[][] = [];
  const fetch = (async () => ({
    ok: true,
    status: 200,
    text: JSON.stringify({ items: executors }),
  })) as unknown as HubFetch;
  const caps = {
    fetch,
    selfHost: async () => ({ relayHost: "mac01", hostname: null }),
    processRun: async (argv: string[]) => {
      probed.push(argv);
      return { exitCode: up.win01 ? 0 : 255, stdout: "", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, probed };
}

describe("実行先の生き死にの確かめ", () => {
  const T = 10_000_000;
  beforeEach(() => {
    state.hostAlive = {};
    state.hostAliveAt = null;
  });

  it("3回続けて届かなければ1回だけ出し、届けば戻ったと出して数え直す", async () => {
    const up = { win01: false };
    const { caps, probed } = fakeCaps(up);
    const r1 = await checkHostsAlive(caps, "https://hub", T);
    const r2 = await checkHostsAlive(caps, "https://hub", T + HOST_ALIVE_EVERY_MS);
    expect(r1.down).toEqual([]);
    expect(r2.down).toEqual([]);
    const r3 = await checkHostsAlive(caps, "https://hub", T + 2 * HOST_ALIVE_EVERY_MS);
    expect(r3.down).toEqual([{ host: "win01", lastOkAt: null }]);
    const r4 = await checkHostsAlive(caps, "https://hub", T + 3 * HOST_ALIVE_EVERY_MS);
    expect(r4.down).toEqual([]);
    expect(probed[0]).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "win01",
      "true",
    ]);

    up.win01 = true;
    const r5 = await checkHostsAlive(caps, "https://hub", T + 4 * HOST_ALIVE_EVERY_MS);
    expect(r5.recovered).toEqual(["win01"]);
    expect(state.hostAlive.win01).toMatchObject({ fails: 0, notified: false });
    const r6 = await checkHostsAlive(caps, "https://hub", T + 5 * HOST_ALIVE_EVERY_MS);
    expect(r6.recovered).toEqual([]);
  });

  it("enabled: false の実行先と自ホストは確かめず、10分は繰り返さない", async () => {
    const { caps, probed } = fakeCaps({ win01: true });
    await checkHostsAlive(caps, "https://hub", T);
    expect(probed.map((a) => a[a.length - 2])).toEqual(["win01"]);
    await checkHostsAlive(caps, "https://hub", T + HOST_ALIVE_EVERY_MS - 1);
    expect(probed).toHaveLength(1);
  });
});
