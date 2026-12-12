import { describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { noteSent } from "../src/lease-motion.js";
import { recordReportSeen, reportKeyOf } from "../src/report-seen.js";
import { state } from "../src/state.js";

function fakeFetch() {
  const events: Record<string, unknown>[] = [];
  const fetch = (async (_url: string, init?: { body?: string }) => {
    if (init?.body) events.push(JSON.parse(init.body) as Record<string, unknown>);
    return { ok: true, status: 201, headers: {}, text: "{}" };
  }) as unknown as HubFetch;
  return { fetch, events };
}

const lease = { id: "lse_00000000000000aa", task_id: "tsk_00000000000000bb" };
const report = (summary: string) => ({ status: "done", summary });

describe("qt_exec_status で先に読んだ報告の記録", () => {
  it("見張りが前の報告のままなら、作業の始まりと新しい済みをその場で記録する", async () => {
    state.execStatusCache = {
      [lease.id]: { state: "finished", reportKey: "done:前の報告", changes: 3 },
    };
    const { fetch, events } = fakeFetch();
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report("新しい報告"),
      }),
    ).toBe(true);
    expect(events.map((e) => (e.payload as { state: string }).state)).toEqual([
      "working",
      "finished",
    ]);
    expect(state.execStatusCache[lease.id]?.reportKey).toBe(reportKeyOf(report("新しい報告")));
    // 見張りや次の呼び出しが同じ報告を見ても、もう記録しない
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report("新しい報告"),
      }),
    ).toBe(false);
    expect(events).toHaveLength(2);
  });

  it("作業中と報告の無い状態は記録しない。見張りが作業中と見ていたら済みだけを足す", async () => {
    const { fetch, events } = fakeFetch();
    state.execStatusCache = { [lease.id]: { state: "working" } };
    expect(await recordReportSeen(fetch, "https://hub.example", lease, { state: "working" })).toBe(
      false,
    );
    expect(await recordReportSeen(fetch, "https://hub.example", lease, { state: "finished" })).toBe(
      false,
    );
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report("済み"),
      }),
    ).toBe(true);
    expect(events.map((e) => (e.payload as { state: string }).state)).toEqual(["finished"]);
  });

  it("済みの出来事に報告の成果物を写す", async () => {
    const { fetch, events } = fakeFetch();
    state.execStatusCache = {};
    state.leaseEpoch = {};
    await recordReportSeen(fetch, "https://hub.example", lease, {
      state: "finished",
      report: {
        status: "needs_input",
        summary: "表だけ",
        artifacts: [{ kind: "commit", ref: "https://vcs.example/commit/199" }],
      },
    });
    expect(events[0]?.payload).toMatchObject({
      state: "finished",
      report_status: "needs_input",
      deliverables: [{ kind: "commit", ref: "https://vcs.example/commit/199" }],
    });
  });

  it("summary の先頭200字が同じでも末尾が違えば別の報告として記録する", async () => {
    const { fetch, events } = fakeFetch();
    const head = "あ".repeat(200);
    state.execStatusCache = {
      [lease.id]: { state: "finished", reportKey: reportKeyOf(report(`${head}前`)) },
    };
    state.leaseEpoch = {};
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report(`${head}後`),
      }),
    ).toBe(true);
    expect(events.map((e) => (e.payload as { state: string }).state)).toEqual([
      "working",
      "finished",
    ]);
  });

  it("送った後の段では、前の段の報告と古い観測を記録しない", async () => {
    const { fetch, events } = fakeFetch();
    state.leaseEpoch = {};
    state.leaseMotion = {};
    state.execStatusCache = {
      [lease.id]: { state: "finished", reportKey: reportKeyOf(report("前の段")) },
    };
    noteSent(lease.id, new Date());
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report("前の段"),
        observed_epoch: state.leaseEpoch[lease.id],
      }),
    ).toBe(false);
    expect(
      await recordReportSeen(fetch, "https://hub.example", lease, {
        state: "finished",
        report: report("新しい段"),
        observed_epoch: (state.leaseEpoch[lease.id] ?? 1) - 1,
      }),
    ).toBe(false);
    expect(events).toHaveLength(0);
  });
});
