import { describe, expect, it } from "vitest";
import { type MachineReport, machineView, unityRoom } from "../src/pure/machine.js";
import { WORKLOADS, assessWorkload } from "../src/pure/workloads.js";

const GB = 1024;
const base: MachineReport = {
  cores: 8,
  load: 4,
  memory: { total_mb: 16 * GB, used_mb: 10 * GB },
  swap: null,
  disk: { total_mb: 1000 * GB, free_mb: 300 * GB },
  heavy: [],
  unity_room: null,
};

describe("マシンの読み方", () => {
  it("スワップに出た分も要る量に足し、物理メモリを超えた量を出す", () => {
    expect(machineView(base)).toMatchObject({ free_mb: 6 * GB, overflow_mb: 0, worst: "ok" });
    const swapped = { ...base, swap: { total_mb: 8 * GB, used_mb: 7 * GB } };
    expect(machineView(swapped)).toMatchObject({
      demand_mb: 17 * GB,
      free_mb: 0,
      overflow_mb: GB,
      memory: "warn",
    });
    const heavy = { ...base, swap: { total_mb: 8 * GB, used_mb: 8 * GB } };
    expect(machineView(heavy).memory).toBe("bad");
  });

  it("重い作業の合計が端末全体の値を超えても、箱の中身が負にならない", () => {
    const heavy = [
      { workload: "unity", folder: null, memory_mb: 12 * GB, origin: "local", minutes: null },
    ] as const;
    const view = machineView({ ...base, heavy: [...heavy] });
    expect(view.other_mb).toBe(0);
    expect(view.demand_mb).toBe(12 * GB);
  });

  it("CPU はコアの数、ディスクは残りの量と割合の悪い方で決める", () => {
    expect(machineView({ ...base, load: 9 }).cpu).toBe("warn");
    expect(machineView({ ...base, load: 13 }).cpu).toBe("bad");
    const disk = (total: number, free: number) =>
      machineView({ ...base, disk: { total_mb: total * GB, free_mb: free * GB } }).disk;
    expect([disk(926, 12), disk(460, 31), disk(465, 65), disk(8000, 200)]).toEqual([
      "bad",
      "warn",
      "ok",
      "bad",
    ]);
    expect(machineView({ ...base, disk: null }).disk).toBe("ok");
  });
});

it("あと何個受けるかの数は、実際に受けるかどうかの判定と食い違わない", () => {
  const unity = WORKLOADS.find((w) => w.id === "unity");
  if (!unity) throw new Error("unity の見積もりがありません");
  for (const memMb of [8 * GB, 16 * GB, 32 * GB])
    for (let running = 0; running < 14; running++) {
      const procs = Array.from({ length: running }, (_, pid) => ({
        workload: unity,
        pid,
        rssMb: 0,
        footprintMb: null,
        projectPath: null,
        worker: false,
      }));
      const room = unityRoom(
        memMb,
        procs.map(() => ({ mb: unity.estimateMb })),
      );
      const { outcome } = assessWorkload({ workload: "unity" }, { memMb, detected: null, procs });
      // 1 個も動いていないときは、見積もりに足りなくても始める
      if (running > 0)
        expect([memMb, running, outcome === "block"]).toEqual([memMb, running, room === 0]);
    }
});
