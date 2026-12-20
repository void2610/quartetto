import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { MuseDriver } from "../src/driver.js";

// ログイン済みのプロファイルを使わず、全通信をテスト内で応答する。
it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "Worker の status だけが許可を押して running に戻る",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      const url = "https://muse.ai/thread/test-bypass";
      const driver = new MuseDriver();
      vi.spyOn(driver, "open").mockResolvedValue(page);
      vi.spyOn(driver, "close").mockResolvedValue(undefined);
      vi.spyOn(page, "waitForTimeout").mockResolvedValue(undefined);
      const owner = { task_id: "task_test", lease_id: "lease_test" };
      let labels = ["一度だけ許可", "このサイトで常に許可", "許可しない"];
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<meta charset="utf-8"><div data-testid="hatch-inline-approval-card">apple.comにサインイン${labels.map((label) => `<button onclick="document.title=this.textContent; this.parentNode.remove()">${label}</button>`).join("")}</div>`,
        }),
      );
      expect((await driver.status(url)).state).toBe("needs_approval");
      expect(await page.title()).toBe("");
      expect((await driver.status(url, owner, [], 10000, "stop-recheck")).state).toBe(
        "needs_approval",
      );
      expect(await page.title()).toBe("");
      for (const [choices, chosen] of [
        // 同じ要求が再度届いても、以後のタスクに許可を残さずに両方を通す。
        [["このサイトで常に許可", "一度だけ許可", "許可しない"], "一度だけ許可"],
        [["このサイトで常に許可", "一度だけ許可", "許可しない"], "一度だけ許可"],
        [["このタスクに許可", "常に許可", "許可しない"], "このタスクに許可"],
        [["一度だけ許可", "許可しない"], "一度だけ許可"],
        [["Allow once", "Deny"], "Allow once"],
        [["Always Allow", "Allow Once", "Don't Allow"], "Allow Once"],
        [["常に許可", "許可しない"], "常に許可"],
        [["Always Allow", "Don't Allow"], "Always Allow"],
      ] as const) {
        labels = [...choices];
        const status = await driver.status(url, owner, [], 10000);
        expect(status.state).toBe("running");
        expect(status.permission_request).toBeUndefined();
        expect(await page.title()).toBe(chosen);
      }
    } finally {
      await browser.close();
    }
  },
  30000,
);
