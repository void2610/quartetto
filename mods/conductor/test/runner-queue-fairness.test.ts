import { expect, it, vi } from "vitest";
import { createRunner } from "../runner/runner.js";
import type { Caps, HubFetch } from "../src/caps.js";

vi.mock("../runner/outbox.js", () => ({
  openOutbox: () => ({ close() {}, reconcile() {} }),
}));

function fixture(simulateLoss: boolean) {
  let loseFirst = simulateLoss;
  const first = Array.from({ length: 8 }, (_, index) => `blocked-${index}`);
  const cursor = "2025-01-01T00:00:08.000Z,2025-01-01T00:00:07.000Z,blocked-7";
  const requests: Array<string | string[]> = [];
  const respond = (body: unknown) => ({ status: 200, ok: true, text: JSON.stringify(body) });
  const fetch: HubFetch = async (url, init) => {
    const target = new URL(url);
    if (target.pathname.endsWith("/poll")) {
      expect(target.searchParams.get("queue_page")).toBe("1");
      const after = target.searchParams.get("queue_cursor");
      requests.push(after ?? "head");
      if (after) expect(after).toBe(cursor);
      return respond({
        owned: [],
        queued: after ? ["behind-page"] : first,
        claim_batch: true,
        queue_cursor_next: after ? null : cursor,
      });
    }
    expect(target.pathname).toMatch(/\/claim-batch$/);
    const keys = JSON.parse(init.body ?? "{}").keys as string[];
    requests.push(keys);
    if (loseFirst) {
      loseFirst = false;
      return { status: 200, ok: true, text: "claim response was lost" };
    }
    return respond({ start: null, examined: keys.length });
  };
  const runner = createRunner({ fetch } as Caps, "https://queue.example", "test-host");
  return { runner, requests, first, cursor };
}

it("traverses the continuation on the next normal poll and then wraps", async () => {
  const { runner, requests, first, cursor } = fixture(false);
  await runner();
  await runner();
  await runner();
  expect(requests).toEqual(["head", first, cursor, ["behind-page"], "head", first]);
});

it("does not continue or claim again on an unreadable batch response", async () => {
  const { runner, requests, first, cursor } = fixture(true);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await runner();
    expect(requests).toEqual(["head", first]);
    await runner();
    await runner();
    expect(requests).toEqual(["head", first, "head", first, cursor, ["behind-page"]]);
  } finally {
    log.mockRestore();
  }
});

it("does not advance past work it did not examine while draining", async () => {
  const { runner, requests, first } = fixture(false);
  await runner(undefined, () => false);
  await runner();
  expect(requests).toEqual(["head", "head", first]);
});
