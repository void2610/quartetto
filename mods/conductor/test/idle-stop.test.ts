import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { IDLE_STOP_TEXT, checkIdleStop, resetIdleStopBounce } from "../src/idle-stop.js";
import { emptyWakeQueue, state } from "../src/state.js";

interface Counts {
  leases?: unknown[];
  agenda?: { kind: string }[];
  tasks?: { data: Record<string, unknown> }[];
  fail?: boolean;
}

function setup(counts: Counts) {
  const events: Record<string, unknown>[] = [];
  const caps = {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (counts.fail) throw new Error("Hub に届きません");
      if (init?.method === "POST") events.push(JSON.parse(init.body ?? "{}"));
      const body = url.includes("/v1/leases")
        ? { items: counts.leases ?? [] }
        : url.includes("/v1/agenda")
          ? { items: counts.agenda ?? [] }
          : url.includes("/v1/tasks")
            ? { items: counts.tasks ?? [] }
            : {};
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    },
  } as unknown as Caps;
  return { caps, events };
}

describe("checkIdleStop", () => {
  beforeEach(() => {
    state.idleStopBounced = false;
    state.wakeQueue = emptyWakeQueue();
  });

  it("3つとも0なら1回目を差し戻し、2回目を通し、どちらも出来事に残す", async () => {
    const t = setup({});
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.text).toBe(IDLE_STOP_TEXT);
    expect(state.wakeQueue.items[0]?.category).toBe("attention");

    expect(await checkIdleStop(t.caps, "http://h", "turn-2")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(t.events.map((e) => e.type)).toEqual([
      "conductor.idle_stop_bounced",
      "conductor.idle_stop_passed",
    ]);
  });

  it("動いている lease があれば差し戻さない", async () => {
    const t = setup({ leases: [{ id: "lse_1" }] });
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(0);
    expect(t.events).toHaveLength(0);
  });

  it("開いた判断のカードがあれば差し戻さない", async () => {
    const t = setup({ agenda: [{ kind: "question_to_human" }] });
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(0);
    expect(t.events).toHaveLength(0);
  });

  it("waiting_on: human のタスクがあれば差し戻さない", async () => {
    const t = setup({ tasks: [{ data: { waiting_on: "human" } }] });
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(0);
    expect(t.events).toHaveLength(0);
  });

  it("人間の新しい発言の後は再び差し戻せる", async () => {
    const t = setup({});
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("bounced");
    expect(await checkIdleStop(t.caps, "http://h", "turn-2")).toBe("passed");
    resetIdleStopBounce();
    expect(await checkIdleStop(t.caps, "http://h", "turn-3")).toBe("bounced");
  });

  it("3つのどれかが1以上になった後は再び差し戻せる", async () => {
    const idle = setup({});
    expect(await checkIdleStop(idle.caps, "http://h", "turn-1")).toBe("bounced");
    expect(await checkIdleStop(idle.caps, "http://h", "turn-2")).toBe("passed");
    const busy = setup({ leases: [{ id: "lse_1" }] });
    expect(await checkIdleStop(busy.caps, "http://h", "turn-3")).toBe("passed");
    expect(await checkIdleStop(idle.caps, "http://h", "turn-4")).toBe("bounced");
  });

  it("Hub に読めないときは差し戻さずに通す", async () => {
    const t = setup({ fail: true });
    expect(await checkIdleStop(t.caps, "http://h", "turn-1")).toBe("skipped");
    expect(state.wakeQueue.items).toHaveLength(0);
    expect(state.idleStopBounced).toBe(false);
  });
});
