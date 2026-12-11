import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// playwright-core は tools/qt-muse の依存を借りる
const require = createRequire(new URL("../qt-muse/package.json", import.meta.url));
const { chromium, devices } = require("playwright-core");
const [jwtPath, outDir] = process.argv.slice(2);
const headers = { "Cf-Access-Jwt-Assertion": readFileSync(jwtPath, "utf8").trim() };
const BASE = "http://localhost:8799";

// 本番の snapshot から画面の行き先 (プロジェクト / タスク / 実行先) を拾う
const snapRes = await fetch(`${BASE}/api/snapshot`, { headers });
const snap = await snapRes.json();
const projectId = snap.projects?.[0]?.id;
const taskId = snap.tasks?.[0]?.id;
const executorId = snap.executors?.[0]?.id;
console.log("行き先:", { projectId, taskId, executorId });

const browser = await chromium.launch({ channel: "chrome", headless: true });

// SHOT_ONLY=desk-resources,phone-resources のように渡すと、その名前の画面だけを撮る
const only = process.env.SHOT_ONLY ? new Set(process.env.SHOT_ONLY.split(",")) : null;

async function shot(ctx, hash, name, after) {
  if (only && !only.has(name)) return;
  const page = await ctx.newPage();
  // 会話の long-poll が開いたままなので networkidle を待たない
  await page.goto(`${BASE}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  if (after) await after(page);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  // body と縦の送りの領域が横のはみ出しを隠すので、ページの幅だけでなく枠を越えた部品と文字も数える
  const outside = await page.evaluate(() => {
    const hits = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      // 閉じたサイドバーなど、画面の外へ丸ごと退いた部品は数えない
      if (r.width === 0 || r.height === 0 || r.left >= window.innerWidth - 1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.position === "absolute" || cs.position === "fixed") {
        continue;
      }
      // 横に送る作りのコードの囲みと表は、中身が幅を越えてよい
      if (el.closest("pre, .table-scroll")) continue;
      // svg は中の図形を自分の枠で切るので、svg の中は数えない
      if (el.parentElement?.closest("svg")) continue;
      let parent = el.parentElement;
      while (parent && parent !== document.body && parent.getBoundingClientRect().width === 0) {
        parent = parent.parentElement;
      }
      if (!parent) continue;
      const pr = parent.getBoundingClientRect();
      const hasText = [...el.childNodes].some(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim().length > 0,
      );
      const spills =
        hasText &&
        cs.overflowX === "visible" &&
        el.clientWidth > 0 &&
        el.scrollWidth > el.clientWidth + 1;
      // 負の margin でわざと枠の外へ寄せた部品は数えない
      const bleeds = Number.parseFloat(cs.marginLeft) < 0 || Number.parseFloat(cs.marginRight) < 0;
      if (spills || (!bleeds && r.right > Math.min(pr.right, window.innerWidth) + 1)) {
        hits.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]}`);
      }
    }
    return hits;
  });
  await page.screenshot({ path: `${outDir}/${name}.png` });
  // 中身はページの中の囲みで送るので、囲みの送れる分だけ画面を縦に伸ばして全体を撮る
  const hidden = await page.evaluate(() => {
    let most = 0;
    for (const el of document.querySelectorAll("main *, .page-wrap")) {
      if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
      most = Math.max(most, el.scrollHeight - el.clientHeight);
    }
    return Math.min(most, 6000);
  });
  const viewport = page.viewportSize();
  if (viewport && hidden > 0) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height + hidden });
    await page.waitForTimeout(200);
  }
  await page.screenshot({ path: `${outDir}/${name}-full.png`, fullPage: true });
  if (viewport && hidden > 0) await page.setViewportSize(viewport);
  console.log(
    name,
    "横のはみ出し(px):",
    overflow,
    "画面の右端を越えた部品:",
    outside.length,
    outside.slice(0, 5).join(" "),
  );
  await page.close();
}

// 指の横のスワイプを起こし、サイドバー (Sheet の dialog) が開いているかを返す
async function swipeSidebar(page, fromX, toX, expectOpen) {
  await page.evaluate(
    ({ fromX, toX }) => {
      const touchAt = (x) =>
        new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 420 });
      const fire = (type, x) => {
        const t = touchAt(x);
        const touches = type === "touchend" ? [] : [t];
        document.body.dispatchEvent(
          new TouchEvent(type, { bubbles: true, touches, changedTouches: [t] }),
        );
      };
      fire("touchstart", fromX);
      fire("touchend", toX);
    },
    { fromX, toX },
  );
  await page
    .locator('[role="dialog"]')
    .first()
    .waitFor({ state: expectOpen ? "visible" : "hidden", timeout: 2000 })
    .catch(() => undefined);
  await page.waitForTimeout(400);
  return page.locator('[role="dialog"]').first().isVisible();
}

// 指の横のスワイプを起こし、作業パネル (Sheet の dialog) が開いているかを返す。swipeSidebar と同じ形
async function swipePanel(page, fromX, toX, expectOpen) {
  await page.evaluate(
    ({ fromX, toX }) => {
      const touchAt = (x) =>
        new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 420 });
      const fire = (type, x) => {
        const t = touchAt(x);
        const touches = type === "touchend" ? [] : [t];
        document.body.dispatchEvent(
          new TouchEvent(type, { bubbles: true, touches, changedTouches: [t] }),
        );
      };
      fire("touchstart", fromX);
      fire("touchend", toX);
    },
    { fromX, toX },
  );
  await page
    .locator(".panel-sheet")
    .first()
    .waitFor({ state: expectOpen ? "visible" : "hidden", timeout: 2000 })
    .catch(() => undefined);
  await page.waitForTimeout(400);
  return page
    .locator(".panel-sheet")
    .first()
    .isVisible()
    .catch(() => false);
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

// 操作して開く状態も撮る: 判断待ちのタスクの返信の欄と、添付画像のビューアー
async function openReply(page) {
  await page.click('button[aria-label*="作業パネル"]', { timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const btn = page.locator('[data-action="task-note-open"]').first();
  await btn.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
  await btn.click({ timeout: 3000 }).catch(() => console.log("返信のボタンが見つかりません"));
  await page.waitForTimeout(500);
}

async function openImage(page) {
  const thumb = page.locator("[data-attachment-thumb]").last();
  await thumb.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
  await thumb.click({ timeout: 3000 }).catch(() => console.log("添付画像が見つかりません"));
  await page.waitForTimeout(800);
}

async function phoneScreens(prefix, colorScheme) {
  const ctx = await browser.newContext({
    ...devices["iPhone 13"],
    colorScheme,
    extraHTTPHeaders: headers,
  });
  await shot(ctx, "#/conductor", `${prefix}-conductor`);
  await shot(ctx, "#/conductor", `${prefix}-menu`, async (p) => {
    await p.click('button[aria-label*="メニュー"]', { timeout: 5000 }).catch(() => undefined);
    await p.waitForTimeout(600);
  });
  await shot(ctx, "#/conductor", `${prefix}-swipe-open`, async (p) => {
    console.log(`${prefix} 右へのスワイプで開いた:`, await swipeSidebar(p, 40, 260, true));
  });
  await shot(ctx, "#/memory", `${prefix}-memory-swipe-closed`, async (p) => {
    const opened = await swipeSidebar(p, 40, 260, true);
    const closed = !(await swipeSidebar(p, 300, 60, false));
    console.log(`${prefix} 記憶の画面で開いて閉じた:`, opened && closed);
  });
  await shot(ctx, "#/conductor", `${prefix}-panel-swipe-open`, async (p) => {
    const opened = await swipePanel(p, 300, 60, true);
    const closed = !(await swipePanel(p, 40, 260, false));
    console.log(
      `${prefix} 左へのスワイプで作業パネルが開いて右へのスワイプで閉じた:`,
      opened && closed,
    );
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

  await shot(ctx, "#/conductor", `${prefix}-decision`, async (p) => {
    await p
      .getByText("判断待ちが")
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
  await shot(ctx, "#/memory", `${prefix}-memory`);
  // 見直しのカードは中の領域で送るので、全体の撮影には写らない。カードまで送って撮る
  await shot(ctx, "#/memory", `${prefix}-memory-review`, async (p) => {
    await p
      .locator("[data-review]")
      .first()
      .evaluate((el) => el.scrollIntoView({ block: "start" }))
      .catch(() => undefined);
    await p.waitForTimeout(400);
  });
  if (executorId) await shot(ctx, `#/resources/${executorId}`, `${prefix}-executor`);
  await shot(ctx, "#/conductor", `${prefix}-reply-open`, openReply);
  await shot(ctx, "#/conductor", `${prefix}-image-viewer`, openImage);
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
  deviceScaleFactor: 1,
  extraHTTPHeaders: headers,
});
await shot(desk, "#/conductor", "desk-conductor");
await shot(desk, "#/conductor", "desk-panel-go-sent", showGoSent);
await shot(desk, "#/conductor", "desk-reply-open", openReply);
await shot(desk, "#/conductor", "desk-image-viewer", openImage);
await shot(desk, "#/resources", "desk-resources");
// 一覧の「…」の設定 (使う・優先の順・同時に動かせる数) を開いた形
await shot(desk, "#/resources", "desk-resources-menu", async (p) => {
  await p
    .click('[data-agent] button[aria-label$="の設定"]', { timeout: 5000 })
    .catch(() => undefined);
  // 開く動きが終わってから撮る
  await p.waitForTimeout(800);
});
await shot(desk, "#/memory", "desk-memory");
if (projectId) await shot(desk, `#/projects/${projectId}`, "desk-project");
if (taskId) await shot(desk, `#/tasks/${taskId}`, "desk-task");
await desk.close();

const deskDark = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 1,
  colorScheme: "dark",
  extraHTTPHeaders: headers,
});
await shot(deskDark, "#/conductor", "desk-dark-conductor");
await shot(deskDark, "#/conductor", "desk-dark-panel-go-sent", showGoSent);
await shot(deskDark, "#/conductor", "desk-dark-reply-open", openReply);
await shot(deskDark, "#/conductor", "desk-dark-image-viewer", openImage);
await deskDark.close();
await browser.close();
