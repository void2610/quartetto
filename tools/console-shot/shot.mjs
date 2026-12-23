// 読み取り専用の確認。対象は run.sh が起動したローカルの Console または開発用 Console。
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { launch } from "./browser.mjs";

const [credentials, out] = process.argv.slice(2);
if (!credentials || !out)
  throw new Error("引数にテスト用 JWT または開発用のログイン HTML と出力先を指定してください。");
const raw = (await readFile(credentials, "utf8")).trim();
const local = raw.match(/action="(http:\/\/qt-[a-f0-9]{24}\.localhost:\d+)\/__local\/login"/);
const origin = local?.[1] ?? "http://localhost:8799";
const token = local ? raw.match(/name="login" value="([\w.-]+)"/)?.[1] : raw;
if (!token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))
  throw new Error("テスト用の署名を確認できません。");
const only = process.env.SHOT_ONLY?.split(",");
await mkdir(out, { recursive: true, mode: 0o700 });
const browser = await launch();
try {
  for (const [prefix, width, height, colorScheme] of [
    ["desk", 1440, 960, "light"],
    ["phone", 390, 844, "light"],
    ["dark", 1280, 900, "dark"],
  ]) {
    if (only && !only.some((name) => name.startsWith(`${prefix}-`))) continue;
    const context = await browser.newContext({
      viewport: { width, height },
      colorScheme,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (local && url.pathname === "/__local/login" && request.method() === "POST")
        return route.continue();
      if (request.method() !== "GET") return route.abort();
      if (local || !url.pathname.startsWith("/api/")) return route.continue();
      const response = await route.fetch({
        headers: { "Cf-Access-Jwt-Assertion": token },
        maxRedirects: 0,
      });
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.name));
    page.on("response", (res) => {
      const url = new URL(res.url());
      if (url.origin === origin && url.pathname.startsWith("/api/") && !res.ok())
        errors.push(`HTTP ${res.status()} ${url.pathname.split("/")[2]}`);
    });
    const pending = new Set();
    page.on("request", (req) => {
      // 変更通知の /api/wait は応答まで長く待つので数えない
      if (new URL(req.url()).pathname !== "/api/wait") pending.add(req);
    });
    for (const done of ["requestfinished", "requestfailed"])
      page.on(done, (req) => pending.delete(req));
    const read = page.waitForResponse(`${origin}/api/status`);
    if (local) {
      await page.setContent(
        `<form method="post" action="${origin}/__local/login"><input type="hidden" name="login" value="${token}"></form>`,
      );
      await page.locator("form").evaluate((form) => form.submit());
    } else await page.goto(`${origin}/#/`, { waitUntil: "domcontentloaded" });
    const response = await read;
    assert.equal(response.status(), 200);
    const { machines, projects } = await response.json();
    const screens = [
      ["overview", "", "overview"],
      ["machines", "machines", "machines"],
      ...machines.map(({ id }) => [
        `machine-${id}`,
        `machines/${encodeURIComponent(id)}`,
        "machines",
      ]),
      ["ai", "ai", "ai"],
      ["projects", "projects", "projects"],
      ...projects.map(({ id }) => [
        `project-${id}`,
        `projects/${encodeURIComponent(id)}`,
        "projects",
      ]),
      ["quartetto", "quartetto", "quartetto"],
      ["settings", "settings", "settings"],
    ];
    for (const [suffix, route, kind] of screens) {
      const name = `${prefix}-${suffix}`;
      if (only && !only.includes(name)) continue;
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, `#/${route}`);
      await page.locator(`[data-page="${kind}"]`).waitFor();
      do await page.waitForTimeout(300);
      while (pending.size);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(out, `${name}.png`), animations: "disabled" });
      const overflow = await page.evaluate(() =>
        Array.from(document.querySelectorAll("html,.page,.page-scroll,.page-inner,.tab-bar"))
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      );
      assert.deepEqual(errors, [], name);
      assert.deepEqual(overflow, [], name);
      console.log(`OK ${name}`);
    }
    // 応答待ちの /api/wait が残ったまま閉じるので、中継の失敗は無視する
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
} finally {
  await browser.close();
}
