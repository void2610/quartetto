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
    const snap = page.waitForResponse(`${origin}/api/snapshot`);
    if (local) {
      await page.setContent(
        `<form method="post" action="${origin}/__local/login"><input type="hidden" name="login" value="${token}"></form>`,
      );
      await page.locator("form").evaluate((form) => form.submit());
    } else await page.goto(`${origin}/#/`, { waitUntil: "domcontentloaded" });
    const response = await snap;
    assert.equal(response.status(), 200);
    const data = await response.json();
    await page.locator("[data-overview]").waitFor();
    const capture = async (suffix) => {
      const name = `${prefix}-${suffix}`;
      if (only && !only.includes(name)) return;
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(out, `${name}.png`), animations: "disabled" });
      const overflow = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll("html,.overview,.ov-card,.page-wrap,.panel-sheet,.mem-screen"),
        )
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      );
      assert.deepEqual(errors, [], name);
      assert.deepEqual(overflow, [], name);
      console.log(`OK ${name}`);
    };
    await capture("overview");
    if (!only || only.includes(`${prefix}-panel`)) {
      await page.locator("[data-panel-toggle]:visible").first().click();
      await page.locator(".panel-sheet").waitFor();
      await capture("panel");
      await page.keyboard.press("Escape");
      await page.locator(".panel-sheet").waitFor({ state: "hidden" });
    }
    const routes = [
      ["resources", "resources", ".res-inner"],
      ["agenda", "agenda", "[data-agenda-view]", "agenda"],
      ["artifacts", "artifacts", "[data-artifacts-view]", "artifacts"],
      ["memory", "memory", "[data-memory-screen]", "memory"],
    ];
    for (const [kind, collection, path] of [
      ["project", "projects", "projects"],
      ["task", "tasks", "tasks"],
      ["agent", "agents", "resources/agents"],
      ["host", "hosts", "resources/hosts"],
    ]) {
      const id = data[collection]?.[0]?.id;
      if (id)
        routes.push([
          kind,
          `${path}/${encodeURIComponent(id)}`,
          "main .page-wrap:not([aria-busy=true])",
        ]);
    }
    for (const [name, route, selector, api] of routes) {
      if (only && !only.includes(`${prefix}-${name}`)) continue;
      const loaded = api
        ? page.waitForResponse((res) => new URL(res.url()).pathname === `/api/${api}`)
        : undefined;
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, `#/${route}`);
      if (loaded) await (await loaded).finished();
      await page.locator(selector).first().waitFor();
      await page
        .locator("main [aria-busy=true],main .skeleton")
        .first()
        .waitFor({ state: "hidden" });
      await capture(name);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
