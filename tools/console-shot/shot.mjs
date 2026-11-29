import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// playwright-core は tools/qt-muse の依存を借りる
const require = createRequire(new URL("../qt-muse/package.json", import.meta.url));
const { chromium, devices } = require("playwright-core");
const [jwtPath, outDir] = process.argv.slice(2);
const headers = { "Cf-Access-Jwt-Assertion": readFileSync(jwtPath, "utf8").trim() };
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function shot(ctx, hash, name, after) {
  const page = await ctx.newPage();
  // 会話の long-poll が開いたままなので networkidle を待たない
  await page.goto(`http://localhost:8799/${hash}`, { waitUntil: "domcontentloaded" });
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

const phone = await browser.newContext({ ...devices["iPhone 13"], extraHTTPHeaders: headers });
await shot(phone, "#/conductor", "phone-conductor");
await shot(phone, "#/conductor", "phone-menu", async (p) => {
  await p.click('button[aria-label*="メニュー"]', { timeout: 5000 }).catch(() => undefined);
  await p.waitForTimeout(500);
});
await shot(phone, "#/conductor", "phone-decision", async (p) => {
  await p
    .getByText("判断待ちが")
    .first()
    .click({ timeout: 5000 })
    .catch(() => undefined);
  await p.waitForTimeout(800);
});
await shot(phone, "#/resources", "phone-resources");
const desk = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 1,
  extraHTTPHeaders: headers,
});
await shot(desk, "#/conductor", "desk-conductor");
await shot(desk, "#/resources", "desk-resources");
await browser.close();
