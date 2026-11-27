// Muse の Web 画面を Playwright で操作するドライバ (MU-01, MU-02, MU-06)。
// プロファイルはリポジトリに入れない。初回だけ人間が手動でログインする。
// 実画面の形 (2026-11-28 確認): 送信は Enter。タスクは /thread/<uuid> の URL を持つ。
// 入力欄は textarea[aria-label="メッセージ"]、発言は .hatch-chat-groupable-bubble。
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseQtReport } from "@quartetto/core/pure/report";
import { type BrowserContext, type Locator, type Page, chromium } from "playwright-core";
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

/** 名前の候補からボタンを探す */
async function buttonByNames(page: Page, names: readonly string[]): Promise<Locator | null> {
  for (const name of names) {
    const loc = page.getByRole("button", { name });
    if ((await loc.count()) > 0) return loc.first();
  }
  return null;
}

/** 入力欄 (textarea) を探す */
async function composer(page: Page): Promise<Locator | null> {
  for (const label of SELECTORS.composerLabels) {
    const loc = page.locator(`textarea[aria-label="${label}"]`);
    if ((await loc.count()) > 0) return loc.first();
  }
  return null;
}

/** 名前に部分一致するボタンがあるか (停止・承認の検出用) */
async function findButtonContaining(page: Page, part: string): Promise<Locator | null> {
  const buttons = await page.getByRole("button").all();
  for (const button of buttons) {
    const label = (await button.getAttribute("aria-label")) ?? (await button.textContent()) ?? "";
    if (label.includes(part)) return button;
  }
  return null;
}

/**
 * 会話の列の中にあるボタンだけを探す。
 * 画面全体で探すと、サイドバーのチャット一覧やナビの「承認」などに誤反応する (2026-11-28 実測)。
 */
async function findButtonInConversation(page: Page, part: string): Promise<Locator | null> {
  // 発言バブル全体の横幅を会話の列とみなす。右側の作業パネル (x が列の外) を除外するため
  const bubbles = await page.locator(SELECTORS.bubbleCss).all();
  let column: { minX: number; maxX: number } | null = null;
  for (const bubble of bubbles) {
    const box = await bubble.boundingBox().catch(() => null);
    if (!box) continue;
    column = column
      ? { minX: Math.min(column.minX, box.x), maxX: Math.max(column.maxX, box.x + box.width) }
      : { minX: box.x, maxX: box.x + box.width };
  }
  const buttons = await page.getByRole("button").all();
  for (const button of buttons) {
    const label = (await button.getAttribute("aria-label")) ?? (await button.textContent()) ?? "";
    if (!label.includes(part)) continue;
    if (!(await button.isVisible().catch(() => false))) continue;
    if (column) {
      const box = await button.boundingBox().catch(() => null);
      if (!box) continue;
      const centerX = box.x + box.width / 2;
      if (centerX < column.minX - 24 || centerX > column.maxX + 24) continue;
    }
    return button;
  }
  return null;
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

  /** 指示書を新しいサイドチャットとして送り、スレッドの URL を返す */
  async submit(goal: string): Promise<{ task_url: string; state: "running" }> {
    const page = await this.open();
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_500);
      const newChat = await buttonByNames(page, SELECTORS.newSideChatNames);
      if (!newChat) {
        const diagnostics = await saveDiagnostics(page, "new-side-chat");
        throw new DriverError("新しいサイドチャットのボタンが見つかりません", diagnostics);
      }
      await newChat.click();
      await page.waitForTimeout(2_000);
      const input = await this.required(page, "goal-input", async () => {
        const loc = await composer(page);
        if (!loc) throw new Error("composer not found");
        await loc.waitFor({ state: "visible", timeout: 15_000 });
        return loc;
      });
      await input.click();
      await page.keyboard.insertText(goal);
      await page.waitForTimeout(500);
      // 実画面では Enter で送信される
      await page.keyboard.press("Enter");
      // タスクの URL は /thread/<uuid> になる
      await page.waitForURL(/\/thread\/[0-9a-f-]+/, { timeout: 30_000 });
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
      await page.waitForTimeout(3_000);
      const texts = await page.locator(SELECTORS.bubbleCss).allInnerTexts();
      const messages = texts
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(-3);
      // 生成中は markdown 要素の属性が直接の信号になる。停止・承認は会話の列の中だけ探す
      const streaming = (await page.locator(SELECTORS.streamingSelector).count()) > 0;
      const stopButton = await findButtonInConversation(page, SELECTORS.stopNamePart);
      const stop = streaming ? (stopButton ?? "streaming") : stopButton;
      let approvalText: string | null = null;
      for (const part of SELECTORS.approvalNameParts) {
        const approvalButton = await findButtonInConversation(page, part);
        if (approvalButton) {
          approvalText = `承認を求められています (${part})`;
          break;
        }
      }
      // 報告が出ていれば、画面の別の場所にある停止ボタンに引きずられず done とみなす
      const last = messages[messages.length - 1] ?? "";
      const hasReport = last.length > 0 && parseQtReport(last) !== null;
      const obs: RawObservation = {
        stopVisible: stop !== null && !hasReport,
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

  /** 会話の全履歴を読む (status の last_messages は最後の3件だけ) */
  async history(taskUrl: string): Promise<{ task_url: string; messages: string[] }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3_000);
      const texts = await page.locator(SELECTORS.bubbleCss).allInnerTexts();
      return {
        task_url: taskUrl,
        messages: texts.map((t) => t.trim()).filter(Boolean),
      };
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "history");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  /** 承認カードのボタンを押す。会話の列の中にある承認ボタンだけを押す */
  async approve(taskUrl: string): Promise<{ ok: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      for (const part of SELECTORS.approvalNameParts) {
        const button = await findButtonInConversation(page, part);
        if (button) {
          await button.click();
          await page.waitForTimeout(1_000);
          return { ok: true };
        }
      }
      const diagnostics = await saveDiagnostics(page, "approve");
      throw new DriverError("承認ボタンが見つかりません", diagnostics);
    } finally {
      await this.close();
    }
  }

  /** 承認や追加指示への返信を送る */
  async reply(taskUrl: string, text: string): Promise<{ ok: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      const input = await this.required(page, "reply-input", async () => {
        const loc = await composer(page);
        if (!loc) throw new Error("composer not found");
        await loc.waitFor({ state: "visible", timeout: 15_000 });
        return loc;
      });
      await input.click();
      await page.keyboard.insertText(text);
      await page.waitForTimeout(500);
      await page.keyboard.press("Enter");
      return { ok: true };
    } finally {
      await this.close();
    }
  }

  /** 実行を取り消す (停止ボタン)。実行中でなければ何もしない */
  async cancel(taskUrl: string): Promise<{ ok: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      const stop = await findButtonInConversation(page, SELECTORS.stopNamePart);
      if (stop) await stop.click();
      return { ok: true };
    } finally {
      await this.close();
    }
  }
}
