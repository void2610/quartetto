import { expect, it } from "vitest";
import { museSubmitBudgetMs } from "../src/driver.js";

it("送信全体の期限は環境変数で 30〜600 秒の範囲で延ばせ、不正な値は既定の 120 秒にする", () => {
  expect(museSubmitBudgetMs({})).toBe(120_000);
  expect(museSubmitBudgetMs({ QT_MUSE_SUBMIT_TIMEOUT_MS: "300000" })).toBe(300_000);
  expect(museSubmitBudgetMs({ QT_MUSE_SUBMIT_TIMEOUT_MS: "900000" })).toBe(600_000);
  expect(museSubmitBudgetMs({ QT_MUSE_SUBMIT_TIMEOUT_MS: "1000" })).toBe(120_000);
  expect(museSubmitBudgetMs({ QT_MUSE_SUBMIT_TIMEOUT_MS: "abc" })).toBe(120_000);
});
