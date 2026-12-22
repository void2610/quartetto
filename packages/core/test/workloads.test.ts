import { expect, it } from "vitest";
import { WORKLOADS, assessWorkload } from "../src/pure/workloads.js";

const unity = WORKLOADS.find((w) => w.id === "unity");
if (!unity) throw new Error("Unity の定義がありません");
const scan = {
  detected: unity,
  memMb: 16384,
  procs: [{ workload: unity, worker: false, rssMb: 11776, footprintMb: null }],
};

it("依頼文にかかわらずフォルダから判定し、予算と同額なら許可する", () => {
  expect(assessWorkload({ goal: "README の編集" }, scan)).toMatchObject({
    outcome: "allow",
    matchedBy: "ProjectSettings/ProjectVersion.txt",
    budgetMb: 14336,
    usedMb: 11776,
    estimateMb: 2560,
  });
});
it("タスクの作業指定とメモリ指定を順に優先する", () => {
  expect(assessWorkload({ workload: "unreal" }, scan)).toMatchObject({
    outcome: "block",
    matchedBy: "workload = unreal",
    estimateMb: 8192,
  });
  expect(assessWorkload({ workload: "unreal", memory_mb: 2048 }, scan)).toMatchObject({
    outcome: "allow",
    matchedBy: "workload = unreal + memory_mb",
    estimateMb: 2048,
  });
});
it("初回の特例、計測失敗、対象外を区別する", () => {
  const small = { ...scan, memMb: 4096, procs: [] };
  expect(assessWorkload({}, small).outcome).toBe("first");
  expect(assessWorkload({ memory_mb: 4096 }, small).outcome).toBe("block");
  expect(assessWorkload({}, null).outcome).toBe("unavailable");
  expect(assessWorkload({}, { ...small, detected: null }).outcome).toBe("unmatched");
});
