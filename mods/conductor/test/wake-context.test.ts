import { expect, it } from "vitest";
import { state } from "../src/state.js";
import { type WakeContext, type WakeMonitor, runMonitors } from "../src/wake-context.js";

it("監視は登録順を守り、条件で見送った回は間隔に数えない", async () => {
  const prev = state.runnersCheckedAt;
  try {
    state.runnersCheckedAt = null;
    const log: string[] = [];
    const monitors: WakeMonitor[] = [
      {
        run: async () => {
          log.push("first");
        },
      },
      {
        enabled: (ctx) => ctx.t !== 0,
        interval: { key: "runnersCheckedAt", ms: 50 },
        run: async () => {
          log.push("runner");
        },
      },
    ];
    for (const t of [0, 1, 50, 51]) await runMonitors(monitors, { t } as WakeContext);
    expect(log).toEqual(["first", "first", "runner", "first", "first", "runner"]);
  } finally {
    state.runnersCheckedAt = prev;
  }
});
