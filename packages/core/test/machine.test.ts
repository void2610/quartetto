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
  const unity = (memory_mb: number) =>
    ({ workload: "unity", folder: null, memory_mb, origin: "local", minutes: null }) as const;

  it("箱は物理メモリの今の使用量で、スワップは別に数える", () => {
    const swapped = { ...base, swap: { total_mb: 10 * GB, used_mb: 9 * GB } };
    expect(machineView(swapped)).toMatchObject({
      free_mb: 6 * GB,
      overflow_mb: 0,
      memory: "ok",
      swap: "warn",
    });
    expect(machineView(base).swap).toBe("ok");
  });

  it("重い作業が端末の使用中の値を超えたら、OS の分を残して箱を描く", () => {
    expect(machineView({ ...base, heavy: [unity(12 * GB)] })).toMatchObject({
      other_mb: 2 * GB,
      free_mb: 2 * GB,
      memory: "ok",
    });
    expect(machineView({ ...base, heavy: [unity(9 * GB), unity(8 * GB)] })).toMatchObject({
      other_mb: 2 * GB,
      free_mb: 0,
      overflow_mb: 3 * GB,
      memory: "bad",
    });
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
