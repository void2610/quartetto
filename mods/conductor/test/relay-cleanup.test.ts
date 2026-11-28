import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { closeLeftoverRelayStreams, leftoverStreams } from "../src/relay-cleanup.js";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const MIN = 60 * 1000;

function ev(seq: number, type: string, host: string, stream: string, created_at: string) {
  return { seq, type, payload: { host, stream }, created_at };
}

describe("leftoverStreams (FIX-30: 閉じ損ねた中継ストリームの特定)", () => {
  it("close が無い古い open を拾い、close 済みと新しい open は拾わない", () => {
    const events = [
      ev(1, "relay.open", "mac02", "aaaa", ago(30 * MIN)),
      ev(2, "relay.open", "mac02", "bbbb", ago(30 * MIN)),
      ev(3, "relay.close", "mac02", "bbbb", ago(29 * MIN)),
      ev(4, "relay.open", "mac01", "cccc", ago(1 * MIN)),
      ev(5, "relay.open", "mac01", "dddd", ago(11 * MIN)),
    ];
    expect(leftoverStreams(events, NOW)).toEqual([
      { host: "mac02", stream: "aaaa" },
      { host: "mac01", stream: "dddd" },
    ]);
  });

  it("別のストリームの close では消えない", () => {
    const events = [
      ev(1, "relay.open", "mac02", "aaaa", ago(30 * MIN)),
      ev(2, "relay.close", "mac02", "zzzz", ago(29 * MIN)),
    ];
    expect(leftoverStreams(events, NOW)).toEqual([{ host: "mac02", stream: "aaaa" }]);
  });
});

describe("closeLeftoverRelayStreams (FIX-30)", () => {
  it("イベントを読み、開きっぱなしのストリームへ close を送る", async () => {
    const posts: string[] = [];
    const items = [
      ev(1, "relay.open", "mac02", "aaaa", ago(30 * MIN)),
      ev(2, "relay.open", "mac02", "bbbb", ago(30 * MIN)),
      ev(3, "relay.close", "mac02", "bbbb", ago(29 * MIN)),
    ];
    const fetch = async (url: string, init: { method: string }) => {
      if (init.method === "GET") {
        return { status: 200, ok: true, text: JSON.stringify({ items }) };
      }
      posts.push(url);
      return { status: 200, ok: true, text: "{}" };
    };
    const caps = { fetch } as unknown as Caps;
    const n = await closeLeftoverRelayStreams(caps, "https://hub.example", new Date(NOW));
    expect(n).toBe(1);
    expect(posts).toEqual(["https://hub.example/v1/relay/mac02/aaaa/close"]);
  });
});
