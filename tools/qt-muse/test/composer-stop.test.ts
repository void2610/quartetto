import type { Locator, Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { MuseDriver, findComposerStop } from "../src/driver.js";
it("選ぶのは表示された会話入力欄の停止ボタン1件だけ", async () => {
  const visible = (shown: boolean) =>
    ({ isVisible: vi.fn(async () => shown) }) as unknown as Locator;
  const shown = visible(true);
  const hidden = visible(false);
  const locator = vi.fn();
  const page = { locator } as unknown as Pick<Page, "locator">;
  locator.mockReturnValue({ all: async () => [hidden, shown] });
  expect(await findComposerStop(page)).toBe(shown);
  expect(locator).toHaveBeenCalledWith('[data-testid="hatch-composer-stop-button"]');
  locator.mockReturnValue({ all: async () => [shown, visible(true)] });
  expect(await findComposerStop(page)).toBeNull();
  locator.mockReturnValue({ all: async () => [hidden] });
  expect(await findComposerStop(page)).toBeNull();
});

it("対象と異なる会話に遷移した場合は停止ボタンを探さない", async () => {
  const locator = vi.fn();
  const page = {
    goto: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    url: () => "https://muse.ai/thread/other",
    locator,
  } as unknown as Page;
  const driver = new MuseDriver();
  vi.spyOn(driver, "open").mockResolvedValue(page);
  vi.spyOn(driver, "close").mockResolvedValue(undefined);
  await expect(driver.cancel("https://muse.ai/thread/owned")).rejects.toThrow("一致しません");
  expect(locator).not.toHaveBeenCalled();
});
