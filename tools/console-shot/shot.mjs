import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// playwright-core は tools/qt-muse の依存を借りる
const require = createRequire(new URL("../qt-muse/package.json", import.meta.url));
const { chromium, devices } = require("playwright-core");
const [jwtPath, outDir] = process.argv.slice(2);
const headers = { "Cf-Access-Jwt-Assertion": readFileSync(jwtPath, "utf8").trim() };
const BASE = process.env.QT_SHOT_BASE ?? "http://localhost:8799";
// panel なら作業パネルの画面だけを撮る (試験用の snapshot で撮るとき)
const ONLY = process.env.QT_SHOT_ONLY ?? "";

// 本番の snapshot から画面の行き先 (プロジェクト / タスク / 実行先) を拾う
const snapRes = await fetch(`${BASE}/api/snapshot`, { headers });
const snap = await snapRes.json();
const projectId = snap.projects?.[0]?.id;
const taskId = snap.tasks?.[0]?.id;
const executorId = snap.executors?.[0]?.id;
console.log("行き先:", { projectId, taskId, executorId });

const browser = await chromium.launch({ channel: "chrome", headless: true });

async function shot(ctx, hash, name, after) {
  const page = await ctx.newPage();
  // 会話の long-poll が開いたままなので networkidle を待たない
  await page.goto(`${BASE}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  if (after) await after(page);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  await page.screenshot({ path: `${outDir}/${name}.png` });
  await page.screenshot({ path: `${outDir}/${name}-full.png`, fullPage: true });
  console.log(name, "横のはみ出し(px):", overflow);
  await page.close();
}

// 「完了にする」を押した後のカード。本番に go を送らず、送れた知らせだけをブラウザの中で起こす
async function showGoSent(page) {
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button[data-action="go"][data-text]')].find(
      (b) => b.offsetParent !== null,
    );
    if (!btn) return;
    window.dispatchEvent(
      new CustomEvent("qt-task-go-sent", { detail: { state: "sent", ref: btn.dataset.ref } }),
    );
    btn.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(400);
}

const PANEL_CARDS = ["you", "running", "stopped"];

async function openPanel(p, isPhone) {
  if (!isPhone) return;
  await p.click('button[aria-label*="作業パネル"]', { timeout: 5000 }).catch(() => undefined);
  await p.waitForTimeout(600);
}

// 作業パネルのカード3つをそれぞれ押した画面と、一覧の先頭の「…」を押した画面を撮る
async function panelShots(ctx, prefix, isPhone) {
  for (const card of PANEL_CARDS) {
    await shot(ctx, "#/conductor", `${prefix}-panel-${card}`, async (p) => {
      await openPanel(p, isPhone);
      await p.click(`[data-stat-card="${card}"]:visible`, { timeout: 5000 }).catch(() => undefined);
      await p.waitForTimeout(600);
    });
    await shot(ctx, "#/conductor", `${prefix}-panel-${card}-more`, async (p) => {
      await openPanel(p, isPhone);
      await p.click(`[data-stat-card="${card}"]:visible`, { timeout: 5000 }).catch(() => undefined);
      await p.waitForTimeout(400);
      const more = p.locator("[data-panel-list] .nav-more:visible").first();
      await more.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      await more.click({ timeout: 5000 }).catch(() => undefined);
      await p.waitForTimeout(600);
    });
  }
}

async function phoneScreens(prefix, colorScheme) {
  const ctx = await browser.newContext({
    ...devices["iPhone 13"],
    colorScheme,
    extraHTTPHeaders: headers,
  });
  if (ONLY === "panel") {
    await shot(ctx, "#/conductor", `${prefix}-conductor`);
    await panelShots(ctx, prefix, true);
    await ctx.close();
    return;
  }
  await shot(ctx, "#/conductor", `${prefix}-conductor`);
  await shot(ctx, "#/conductor", `${prefix}-menu`, async (p) => {
    await p.click('button[aria-label*="メニュー"]', { timeout: 5000 }).catch(() => undefined);
    await p.waitForTimeout(600);
  });
  await shot(ctx, "#/conductor", `${prefix}-panel`, async (p) => {
    await p.click('button[aria-label*="作業パネル"]', { timeout: 5000 }).catch(() => undefined);
    await p.waitForTimeout(600);
  });
  await shot(ctx, "#/conductor", `${prefix}-panel-go-sent`, async (p) => {
    await p.click('button[aria-label*="作業パネル"]', { timeout: 5000 }).catch(() => undefined);
    await p.waitForTimeout(600);
    await showGoSent(p);
  });
  await panelShots(ctx, prefix, true);
  await shot(ctx, "#/conductor", `${prefix}-decision`, async (p) => {
    await p
      .getByText("あなた待ちが")
      .first()
      .click({ timeout: 5000 })
      .catch(() => undefined);
    await p.waitForTimeout(800);
  });
  await shot(ctx, "#/conductor", `${prefix}-longpress`, async (p) => {
    // CN-27: 会話の吹き出しを長押しして下から出るメニューが開くかを見る
    const bubble = p.locator(".bubble, .msg-bubble, [data-message]").first();
    const box = await bubble.boundingBox().catch(() => null);
    if (box) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await p.dispatchEvent("body", "pointerdown", { pointerType: "touch" }).catch(() => undefined);
      await bubble
        .evaluate(
          (el, { cx: _cx, cy: _cy }) => {
            const opts = { bubbles: true, pointerType: "touch", isPrimary: true };
            el.dispatchEvent(new PointerEvent("pointerdown", opts));
          },
          { cx, cy },
        )
        .catch(() => undefined);
      await p.waitForTimeout(700);
    }
    await p.waitForTimeout(600);
  });
  if (projectId) {
    await shot(ctx, `#/projects/${projectId}`, `${prefix}-project`);
    await shot(ctx, `#/projects/${projectId}`, `${prefix}-project-label`, async (p) => {
      await p
        .locator("[data-project-label-open]")
        .click({ timeout: 5000 })
        .catch(() => undefined);
      await p.waitForTimeout(600);
    });
  }
  if (taskId) await shot(ctx, `#/tasks/${taskId}`, `${prefix}-task`);
  await shot(ctx, "#/resources", `${prefix}-resources`);
  if (executorId) await shot(ctx, `#/resources/${executorId}`, `${prefix}-executor`);
  await shot(ctx, "#/conductor", `${prefix}-search`, async (p) => {
    await p.click("[data-search-open]", { timeout: 5000 }).catch(() => undefined);
    await p.waitForTimeout(600);
  });
  await ctx.close();
}

await phoneScreens("phone", "light");
await phoneScreens("phone-dark", "dark");

const desk = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 2,
  extraHTTPHeaders: headers,
});
await shot(desk, "#/conductor", "desk-conductor");
await shot(desk, "#/conductor", "desk-panel-go-sent", showGoSent);
await panelShots(desk, "desk", false);
if (ONLY !== "panel") {
  await shot(desk, "#/resources", "desk-resources");
  if (projectId) await shot(desk, `#/projects/${projectId}`, "desk-project");
  if (taskId) await shot(desk, `#/tasks/${taskId}`, "desk-task");
}
await desk.close();

const deskDark = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
  extraHTTPHeaders: headers,
});
await shot(deskDark, "#/conductor", "desk-dark-conductor");
await shot(deskDark, "#/conductor", "desk-dark-panel-go-sent", showGoSent);
await panelShots(deskDark, "desk-dark", false);
await deskDark.close();
await browser.close();
