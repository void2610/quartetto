import { expect, it } from "vitest";
import { closeStopsWorker, instructionHolds } from "../runner/control.js";

const base = { control: "close" as const, cancelled: false, exit: undefined, thread: true };

it("会話の Worker は入力待ちや利用上限でも、プロセスの終了を待たずに close で閉じる", () => {
  expect(closeStopsWorker({ ...base, state: "needs_input" })).toBe(true);
  expect(closeStopsWorker({ ...base, state: "usage_limited" })).toBe(true);
});

it("CLI の Worker は終了記録があるときだけ close で閉じ、動いている間は閉じない", () => {
  expect(closeStopsWorker({ ...base, thread: false, exit: 0, state: "needs_input" })).toBe(true);
  expect(closeStopsWorker({ ...base, thread: false, exit: null, state: "needs_input" })).toBe(
    false,
  );
});

it("作業中・停止指定なし・取り消し中は close の扱いにしない", () => {
  expect(closeStopsWorker({ ...base, state: "working" })).toBe(false);
  expect(closeStopsWorker({ ...base, control: null, state: "needs_input" })).toBe(false);
  expect(closeStopsWorker({ ...base, cancelled: true, state: "needs_input" })).toBe(false);
});

it("close と cancel を受けた作業は、追加指示の未完了で保留に戻さない", () => {
  expect(instructionHolds({ control: null, cancelled: false })).toBe(true);
  expect(instructionHolds({ control: "interrupt", cancelled: false })).toBe(true);
  expect(instructionHolds({ control: "close", cancelled: false })).toBe(false);
  expect(instructionHolds({ control: "cancel", cancelled: true })).toBe(false);
  expect(instructionHolds({ control: null, cancelled: true })).toBe(false);
});
