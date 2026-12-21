import { beforeEach, describe, expect, it } from "vitest";
import { acceptanceRefusal, lastReportAt } from "../src/acceptance.js";
import type { Caps, HubFetch } from "../src/caps.js";

const TASK = "tsk_0123456789abcdef";
const SYM = "sym_0123456789abcdef";
const REPORT_AT = "2026-12-10T05:00:00.000Z";
const reportMs = Date.parse(REPORT_AT);

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

describe("受け取りの無い閉じを断る (acceptanceRefusal)", () => {
  const LEASE = "lse_0123456789abcdef";
  const finished = {
    type: "worker.status",
    lease_id: LEASE,
    created_at: REPORT_AT,
    payload: { state: "finished" },
  };
  const fetchTask = (task: Record<string, unknown>) =>
    (async () => json(200, task)) as unknown as HubFetch;
  const symptoms = [{ id: SYM, words: "レンズの向こうが見える" }];

  it("症状の無いタスクは通す", async () => {
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms: [], recent_events: [finished] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("済みを報告した Worker を、受け取らないまま閉じようとしたら症状の原文を挙げて断る", async () => {
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, recent_events: [finished] }),
      "https://hub.example",
      TASK,
      LEASE,
    );
    expect(reason).toContain("レンズの向こうが見える");
    expect(reason).toContain("検収");
  });

  it("最後の報告の後に受け取っていれば通す", async () => {
    const accepted = { type: "task.accepted", created_at: "2026-12-10T05:10:00.000Z", payload: {} };
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms, recent_events: [accepted, finished] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("最後の報告を差し戻した後に閉じようとしたら、続けさせる道と Worker を替える道を案内して断る", async () => {
    const failed = {
      type: "task.acceptance_failed",
      created_at: "2026-12-10T05:10:00.000Z",
      payload: {},
    };
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, recent_events: [failed, finished] }),
      "https://hub.example",
      TASK,
      LEASE,
    );
    expect(reason).toContain("差し戻し済み");
    expect(reason).toContain("追加指示");
    expect(reason).toContain("停止");
  });

  it("済みを報告していない Worker を閉じるのは止めない (完了にならないため)", async () => {
    expect(
      await acceptanceRefusal(
        fetchTask({ symptoms, recent_events: [] }),
        "https://hub.example",
        TASK,
        LEASE,
      ),
    ).toBeNull();
  });

  it("Runner 自身の作業 (lease を渡さない) は、作業を始めた後の受け取りが無ければ断る", async () => {
    const reason = await acceptanceRefusal(
      fetchTask({ symptoms, leases: [{ acquired_at: REPORT_AT }], recent_events: [] }),
      "https://hub.example",
      TASK,
    );
    expect(reason).toContain(SYM);
  });
});
