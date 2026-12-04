import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { notifyHumanWaits } from "../src/human-notify.js";
import { state } from "../src/state.js";

interface Run {
  argv: string[];
  stdin?: string;
}

function setup(opts: {
  cards?: { id: string; kind: string; content: string }[];
  tasks?: { id: string; title: string; data: Record<string, unknown> }[];
  exitCode?: number;
}) {
  const runs: Run[] = [];
  const events: Record<string, unknown>[] = [];
  const caps = {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") events.push(JSON.parse(init.body ?? "{}"));
      const body = url.includes("/v1/agenda")
        ? { items: opts.cards ?? [] }
        : url.includes("/v1/tasks")
          ? { items: opts.tasks ?? [] }
          : {};
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    },
    processRun: async (argv: string[], init?: { stdin?: string }) => {
      runs.push({ argv, stdin: init?.stdin });
      return { exitCode: opts.exitCode ?? 0, stdout: "", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, runs, events };
}

describe("notifyHumanWaits", () => {
  beforeEach(() => {
    state.humanNotified = new Set();
  });

  it("新しい件で1回だけ知らせ、同じ件では2度呼ばない", async () => {
    const t = setup({
      tasks: [
        { id: "tsk_1", title: "x", data: { waiting_on: "human", human_action: "UAC を承認" } },
      ],
    });
    expect(await notifyHumanWaits(t.caps, "http://h")).toBe(1);
    expect(await notifyHumanWaits(t.caps, "http://h")).toBe(0);
    expect(t.runs).toHaveLength(1);
    expect(JSON.parse(t.runs[0]?.stdin ?? "{}").message).toContain("UAC を承認");
    expect(t.events[0]?.type).toBe("human.notified");
  });

  it("同じ見回りの複数件を1通に束ねる", async () => {
    const t = setup({
      cards: [{ id: "agd_1", kind: "question_to_human", content: "どちらにする？" }],
      tasks: [
        { id: "tsk_1", title: "x", data: { waiting_on: "human", human_action: "UAC を承認" } },
      ],
    });
    await notifyHumanWaits(t.caps, "http://h");
    expect(t.runs).toHaveLength(1);
    const msg = JSON.parse(t.runs[0]?.stdin ?? "{}").message as string;
    expect(msg).toBe("人の手の作業 1件・判断 1件：UAC を承認 ほか");
  });

  it("notify.sh が無い(終了コード1)ときは失敗せず記録もしない", async () => {
    const t = setup({
      cards: [{ id: "agd_1", kind: "question_to_human", content: "q" }],
      exitCode: 1,
    });
    await expect(notifyHumanWaits(t.caps, "http://h")).resolves.toBe(0);
    expect(t.events).toHaveLength(0);
  });
});
