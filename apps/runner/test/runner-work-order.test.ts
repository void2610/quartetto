import { expect, it } from "vitest";
import { runRunnerWork } from "../runner/work-order.js";

it("制御と未送信の終了報告を先に扱い、遅い Muse 照会より先に別の依頼を取得する", async () => {
  const called: string[] = [];
  let entered!: () => void;
  let resume!: () => void;
  const observingMuse = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blockedMuse = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const pass = runRunnerWork(["muse", "stop", "terminal"], ["new", "new"], {
    urgent: (row) => row !== "muse",
    observe: async (row) => {
      called.push(row);
      if (row === "muse") {
        entered();
        await blockedMuse;
      }
    },
    claim: async (key) => {
      called.push(`claim:${key}`);
    },
    canClaim: () => true,
  });
  try {
    await observingMuse;
    expect(called).toEqual(["stop", "terminal", "claim:new", "muse"]);
  } finally {
    resume();
    await pass;
  }
});

it("引き受けが途中で無効になっても、開始済みの記録と担当済みの照会を続ける", async () => {
  let allowed = true;
  const called: string[] = [];
  await runRunnerWork(["owned"], ["first", "second"], {
    urgent: () => false,
    observe: async (row) => {
      called.push(row);
    },
    claim: async (key) => {
      called.push(key);
      allowed = false;
      called.push("launch recorded");
    },
    canClaim: () => allowed,
  });
  expect(called).toEqual(["first", "launch recorded", "owned"]);
});
