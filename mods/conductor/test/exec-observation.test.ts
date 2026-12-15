import { beforeEach, expect, it, vi } from "vitest";
import type { Caps } from "../src/caps.js";
import { execStatusForLease } from "../src/exec-status.js";
import { reportKeyOf } from "../src/report-seen.js";
import { state } from "../src/state.js";
const { read, gate, link } = vi.hoisted(() => ({ read: vi.fn(), gate: vi.fn(), link: vi.fn() }));
vi.mock("../src/exec-context.js", () => ({
  fetchLeaseContext: async () => ({ lease: { id: "test" }, worker: { kind: "codex" } }),
}));
vi.mock("../src/adapters/registry.js", async (original) => ({
  ...(await original<typeof import("../src/adapters/registry.js")>()),
  createAdapter: () => ({ status: read }),
}));
vi.mock("../src/report-ci.js", () => ({ gateFinishedReport: gate }));
vi.mock("../src/exec-artifacts.js", () => ({ linkReportedArtifacts: link, linkReportedPr: link }));
vi.mock("../src/exec-branches.js", () => ({ adoptReportedBranch: link }));
const result = { state: "finished", report: { summary: "前の報告" } };
const observe = () => execStatusForLease({} as Caps, "https://hub.example", { id: "test" });
beforeEach(() => {
  vi.clearAllMocks();
  state.leaseEpoch = { test: 1 };
  state.execStatusCache = {};
  read.mockResolvedValue(result);
  gate.mockResolvedValue(result);
});
it("照会中に追加入力が届いたら古い報告で CI を始めず、成果物も登録しない", async () => {
  read.mockImplementationOnce(async () => {
    state.leaseEpoch.test = 2;
    return result;
  });
  await observe();
  expect(gate).not.toHaveBeenCalled();
  expect(link).not.toHaveBeenCalled();
});
it("CI の確認中に次の指示が届いたら前の報告の登録を中止する", async () => {
  gate.mockImplementationOnce(async () => {
    state.leaseEpoch.test = 2;
    return result;
  });
  await observe();
  expect(link).not.toHaveBeenCalled();
});
it("前のターンと同じ報告が残っている間は受理しない", async () => {
  state.execStatusCache.test = {
    state: "working",
    epoch: 1,
    reportKey: reportKeyOf(result.report),
  };
  await observe();
  expect(gate).not.toHaveBeenCalled();
  expect(link).not.toHaveBeenCalled();
});
it("現在の報告だけを登録する", async () => {
  expect(await observe()).toMatchObject({ state: "finished", observed_epoch: 1 });
  expect(link).toHaveBeenCalledTimes(3);
});
