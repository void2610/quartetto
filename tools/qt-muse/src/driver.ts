// Muse の Web 画面を Playwright で操作するドライバ (MU-01, MU-02, MU-06)。
// プロファイルはリポジトリに入れない。初回だけ人間が手動でログインする。
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, type Page, chromium } from "playwright-core";
import { MUSE_BASE_URL, SELECTORS } from "./selectors.js";
import { type MuseStatus, type RawObservation, toMuseStatus } from "./state.js";

export const PROFILE_DIR =
  process.env.QT_MUSE_PROFILE ?? join(homedir(), ".local", "share", "qt-muse", "profile");
export const DIAGNOSTICS_DIR =
  process.env.QT_MUSE_DIAGNOSTICS ?? join(homedir(), ".local", "share", "qt-muse", "diagnostics");

/** MU-05: 終了コード 3 (画面の要素が見つからない) に対応する失敗 */
export class DriverError extends Error {
  readonly diagnostics?: string;
  constructor(message: string, diagnostics?: string) {
    super(message);
    this.diagnostics = diagnostics;
  }
}

async function saveDiagnostics(page: Page, label: string): Promise<string> {
  mkdirSync(DIAGNOSTICS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = join(DIAGNOSTICS_DIR, `${stamp}-${label}`);
  try {
    await page.screenshot({ path: `${base}.png` });
    writeFileSync(`${base}.html`, await page.content());
  } catch {
    // 保存自体の失敗は元のエラーを優先する
  }
  return base;
}

export class MuseDriver {
  private context: BrowserContext | null = null;

  async open(): Promise<Page> {
    // MU-01: launchPersistentContext でプロファイルを保持。MU-02: 画面ありの Chrome
    this.context = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: "chrome",
      headless: false,
    });
    const page = this.context.pages()[0] ?? (await this.context.newPage());
    return page;
  }

  async close(): Promise<void> {
    await this.context?.close();
    this.context = null;
  }

  private async required<T>(page: Page, label: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const diagnostics = await saveDiagnostics(page, label);
      throw new DriverError(
        `要素が見つかりません: ${label} (${err instanceof Error ? err.message : String(err)})`,
        diagnostics,
      );
    }
  }

  /** 指示書を新しいタスクとして送り、タスクの URL を返す */
  async submit(goal: string): Promise<{ task_url: string; state: "running" }> {
    const page = await this.open();
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
      const newTask = page.getByRole(SELECTORS.newTask.role, { name: SELECTORS.newTask.name });
      if ((await newTask.count()) > 0) await newTask.first().click();
      const input = page.getByRole(SELECTORS.goalInput.role, { name: SELECTORS.goalInput.name });
      await this.required(page, "goal-input", async () => {
        await input.first().waitFor({ state: "visible", timeout: 15_000 });
      });
      await input.first().fill(goal);
      await this.required(page, "send", async () => {
        await page.getByRole(SELECTORS.send.role, { name: SELECTORS.send.name }).first().click();
      });
      await page.waitForTimeout(1_000);
      return { task_url: page.url(), state: "running" };
    } finally {
      await this.close();
    }
  }

  /** タスクの状態を読む */
  async status(taskUrl: string): Promise<MuseStatus> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1_500);
      const stopVisible =
        (await page.getByRole(SELECTORS.stop.role, { name: SELECTORS.stop.name }).count()) > 0;
      const approvalEl = page.locator(SELECTORS.approvalContainerCss).first();
      const approvalText =
        (await approvalEl.count()) > 0
          ? ((await approvalEl.textContent()) ?? "").trim() || null
          : null;
      const texts = await page.locator(SELECTORS.messageCss).allTextContents();
      const messages = texts
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(-3);
      const obs: RawObservation = {
        stopVisible,
        approvalText,
        messages,
        errorText: null,
      };
      return toMuseStatus(obs);
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "status");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  /** 承認や追加指示への返信を送る */
  async reply(taskUrl: string, text: string): Promise<{ ok: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      const input = page.getByRole(SELECTORS.goalInput.role, { name: SELECTORS.goalInput.name });
      await this.required(page, "reply-input", async () => {
        await input.first().waitFor({ state: "visible", timeout: 15_000 });
      });
      await input.first().fill(text);
      await this.required(page, "reply-send", async () => {
        await page.getByRole(SELECTORS.send.role, { name: SELECTORS.send.name }).first().click();
      });
      return { ok: true };
    } finally {
      await this.close();
    }
  }

  /** 実行を取り消す (停止ボタン) */
  async cancel(taskUrl: string): Promise<{ ok: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await this.required(page, "cancel-stop", async () => {
        await page
          .getByRole(SELECTORS.stop.role, { name: SELECTORS.stop.name })
          .first()
          .click({ timeout: 10_000 });
      });
      return { ok: true };
    } finally {
      await this.close();
    }
  }
}
