import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { HOST_ALIVE_EVERY_MS, checkHostsAlive } from "../src/host-alive.js";
import { state } from "../src/state.js";

const hosts = [
  { id: "win-a", start: "relay", enabled: true, config: { ssh_host: "win-a" } },
  { id: "mac-b", start: "relay", enabled: false, config: { ssh_host: "mac-b" } },
  { id: "mac-a", start: "relay", enabled: true, config: { ssh_host: "mac-a" } },
  { id: "cloud", start: "container", enabled: true, config: { environment_id: "env_x" } },
];

function fakeCaps(up: { winA: boolean }) {
  const probed: string[][] = [];
  const fetch = (async () => ({
    ok: true,
    status: 200,
    text: JSON.stringify({ items: hosts }),
  })) as unknown as HubFetch;
  const caps = {
    fetch,
    selfHost: async () => ({ relayHost: "mac-a", hostname: null }),
    processRun: async (argv: string[]) => {
      probed.push(argv);
      return { exitCode: up.winA ? 0 : 255, stdout: "", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, probed };
}

describe("エージェントの生き死にの確かめ", () => {
  const T = 10_000_000;
  beforeEach(() => {
    state.hostAlive = {};
    state.hostAliveAt = null;
  });

  it("3回続けて届かなければ1回だけ出し、届けば戻ったと出して数え直す", async () => {
    const up = { winA: false };
    const { caps, probed } = fakeCaps(up);
    const r1 = await checkHostsAlive(caps, "https://hub", T);
    const r2 = await checkHostsAlive(caps, "https://hub", T + HOST_ALIVE_EVERY_MS);
    expect(r1.down).toEqual([]);
    expect(r2.down).toEqual([]);
    const r3 = await checkHostsAlive(caps, "https://hub", T + 2 * HOST_ALIVE_EVERY_MS);
    expect(r3.down).toEqual([{ host: "win-a", lastOkAt: null }]);
    const r4 = await checkHostsAlive(caps, "https://hub", T + 3 * HOST_ALIVE_EVERY_MS);
    expect(r4.down).toEqual([]);
    expect(probed[0]).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "win-a",
      "true",
    ]);

    up.winA = true;
    const r5 = await checkHostsAlive(caps, "https://hub", T + 4 * HOST_ALIVE_EVERY_MS);
    expect(r5.recovered).toEqual(["win-a"]);
    expect(state.hostAlive["win-a"]).toMatchObject({ fails: 0, notified: false });
    const r6 = await checkHostsAlive(caps, "https://hub", T + 5 * HOST_ALIVE_EVERY_MS);
    expect(r6.recovered).toEqual([]);
  });

  it("enabled: false のエージェントと自ホストは確かめず、10分は繰り返さない", async () => {
    const { caps, probed } = fakeCaps({ winA: true });
    await checkHostsAlive(caps, "https://hub", T);
    expect(probed.map((a) => a[a.length - 2])).toEqual(["win-a"]);
    await checkHostsAlive(caps, "https://hub", T + HOST_ALIVE_EVERY_MS - 1);
    expect(probed).toHaveLength(1);
  });
});
