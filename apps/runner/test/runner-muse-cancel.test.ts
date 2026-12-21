import { expect, it, vi } from "vitest";
import { observeOwnedThread, requestThreadCancel } from "../runner/muse-cancel.js";

it("Muse の状態が空でも明示した停止を送り、不明な応答では再送せず担当を維持する", async () => {
  const cancel = vi.fn().mockResolvedValue("unconfirmed");
  const read = vi.fn().mockRejectedValue(new Error("qt-muse の出力を解釈できません: "));
  let requested = false;
  const held: string[] = [];
  const recover = async () => {
    if (requested) return;
    const outcome = await requestThreadCancel(cancel, "Muse");
    requested = outcome.requested;
    held.push(outcome.reason);
  };
  expect(await observeOwnedThread(read, recover)).toBeNull();
  expect(await observeOwnedThread(read, recover)).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(held).toEqual(["Muse の停止結果を再送せず確認しています"]);
});

it("状態が読めた場合や明示した停止がない場合は例外経路で停止しない", async () => {
  const recover = vi.fn();
  expect(await observeOwnedThread(async () => "done", recover)).toBe("done");
  expect(recover).not.toHaveBeenCalled();
  const error = new Error("cannot read");
  await expect(observeOwnedThread(() => Promise.reject(error), undefined)).rejects.toBe(error);
  expect(recover).not.toHaveBeenCalled();
});

it("停止ボタンを押していない明示応答は次回照会の再試行を許す", async () => {
  const result = await requestThreadCancel(async () => "not_clicked", "Muse");
  expect(result).toEqual({
    requested: false,
    clickAcknowledged: false,
    reason: "対象の停止ボタンを確認できず、押さずに再確認しています",
  });
});

it.each([
  ["clicked", true],
  ["unconfirmed", false],
  [undefined, false],
] as const)("停止の肯定証拠を応答から混同せず分類する (%s)", async (stop, acknowledged) => {
  const result = await requestThreadCancel(async () => stop, "Muse");
  expect(result).toMatchObject({ requested: true, clickAcknowledged: acknowledged });
});
