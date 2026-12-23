// ビルド済みの Console を合成データで操作する。ネットワークにも実際の Hub にも接続しない。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { launch } from "./browser.mjs";
const root = fileURLToPath(new URL("../../apps/console/public", import.meta.url));
const out = process.argv[2];
if (!out) throw new Error("出力先のディレクトリが必要です");
await mkdir(out, { recursive: true });
const origin = "http://localhost";
const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
const later = (minutes) => ago(-minutes);
const dates = { created_at: ago(90), updated_at: ago(3) };
const GB = 1024;

function host(id, name, start, labels, extra) {
  return {
    ...dates,
    id,
    name,
    start,
    labels,
    labels_reported_at: ago(30),
    max_concurrency: 4,
    one_lease_per_project: false,
    config: { repo_root: "~/src" },
    enabled: true,
    sort_order: 1,
    active: 0,
    connected: true,
    report: null,
    runner: { state: "ready", enabled: true, checked_at: ago(0) },
    missing_projects: [],
    folders: Object.fromEntries(
      ["orchard", "tidepool", "atlas"].map((id) => [id, { state: "ok", work: null }]),
    ),
    ...extra,
  };
}
const unity = (folder, gb, origin, minutes) => ({
  workload: "unity",
  folder,
  memory_mb: gb * GB,
  origin,
  minutes,
});
const agent = (id, kind, name, sort_order, extra) => ({
  ...dates,
  id,
  kind,
  name,
  sort_order,
  is_primary: false,
  pool_id: null,
  needs: [],
  abilities: ["coding"],
  max_concurrency: null,
  config: {},
  enabled: true,
  active: 0,
  fit_host_ids: ["studio", "laptop"],
  ...extra,
});
const pool = (id, windows, extra) => ({
  ...dates,
  id,
  capacity: null,
  paused_until: null,
  description: "",
  active: 0,
  usage: windows && { windows, level: "ok", measured_at: ago(4) },
  ...extra,
});
const provider = (id, name, sort_order, extra) => ({
  ...dates,
  id,
  name,
  sort_order,
  pool_id: null,
  enabled: true,
  max_concurrency: null,
  model: null,
  active: 0,
  key_host_count: 2,
  last_used_at: null,
  ...extra,
});
const sharedRule = "求められた範囲を超える機能を足さない";
const project = (id, name, emoji, mode, requires, rules) => ({
  ...dates,
  id,
  name: id,
  display_name: name,
  emoji,
  repo: `sample-team/${id}`,
  config: {
    branch_policy: { mode, base: "main" },
    default_requires: requires,
    brief_rules: rules,
  },
  status: "active",
});
const dayBefore = (n) => new Date(now - n * 86_400_000).toISOString().slice(0, 10);

function status(empty) {
  const service = {
    version: "0123456789abcdef",
    last_request_at: null,
    last_github_at: null,
    monitor: true,
    platform: null,
  };
  const base = {
    machines: [],
    occupants: [],
    agents: [],
    providers: [],
    pools: [],
    projects: [],
    archived_projects: [],
  };
  if (empty) return { ...base, service: { ...service, monitor: false } };
  return {
    machines: [
      host("tower", "tower", "relay", ["os:linux", "os:windows", "tool:claude", "tool:unity"], {
        report: {
          cores: 16,
          load: 1.6,
          memory: { total_mb: 15.9 * GB, used_mb: 11.5 * GB },
          swap: null,
          disk: { total_mb: 465 * GB, free_mb: 65 * GB },
          heavy: [],
          unity_room: null,
        },
        missing_projects: ["orchard"],
        folders: {
          orchard: { state: "missing", work: null },
          tidepool: { state: "ok", work: null },
          atlas: { state: "ok", work: null },
        },
      }),
      host("laptop", "laptop", "relay", ["os:macos", "tool:claude", "tool:codex", "tool:unity"], {
        sort_order: 2,
        active: 1,
        report: {
          cores: 10,
          load: 6.9,
          memory: { total_mb: 32 * GB, used_mb: 20.7 * GB },
          swap: { total_mb: 7 * GB, used_mb: 1.1 * GB },
          disk: { total_mb: 926 * GB, free_mb: 12 * GB },
          heavy: [unity("orchard", 6.6, "local", 155)],
          unity_room: 10,
        },
      }),
      host("studio", "studio", "relay", ["os:macos", "tool:claude", "tool:agy", "tool:unity"], {
        sort_order: 3,
        active: 2,
        report: {
          cores: 8,
          load: 13.8,
          memory: { total_mb: 16 * GB, used_mb: 12.7 * GB },
          swap: { total_mb: 9.2 * GB, used_mb: 7.9 * GB },
          disk: { total_mb: 460 * GB, free_mb: 31 * GB },
          heavy: [
            unity("tidepool", 7.6, "local", 272),
            unity("orchard", 3.9, "ci", 8),
            unity("orchard", 3.7, "ai", 3),
          ],
          unity_room: 2,
        },
        folders: {
          orchard: { state: "ok", work: { branch: "feat/harvest", changes: 3, unpushed: 0 } },
          tidepool: { state: "ok", work: null },
          atlas: { state: "ok", work: null },
        },
      }),
      host("cloud", "クラウド", "container", ["os:linux", "tool:claude"], {
        sort_order: 4,
        max_concurrency: null,
        connected: null,
        runner: null,
        config: {},
      }),
    ],
    occupants: [
      {
        host_id: "studio",
        agent_id: "claude",
        provider_id: null,
        project_id: "tidepool",
        acquired_at: ago(20),
      },
      {
        host_id: "studio",
        agent_id: "muse",
        provider_id: null,
        project_id: "orchard",
        acquired_at: ago(8),
      },
    ],
    agents: [
      agent("muse", "muse", "Muse", 5, {
        is_primary: true,
        pool_id: "muse-subscription",
        config: { control_host: "tower" },
      }),
      agent("claude", "claude", "Claude", 1, { pool_id: "claude-subscription" }),
      agent("antigravity", "antigravity", "Antigravity", 2, {
        pool_id: "google-pro",
        max_concurrency: 2,
      }),
      agent("codex", "codex", "Codex", 3, { pool_id: "chatgpt-subscription" }),
      agent("claude-api", "claude-api", "Claude API", 4, {}),
    ],
    providers: [
      provider("first", "First Provider", 1, { last_used_at: ago(1500) }),
      provider("second", "Second Provider", 2, { key_host_count: 1 }),
      provider("third", "Third Provider", 3, { enabled: false }),
    ],
    pools: [
      pool("muse-subscription", [
        { kind: "seven_day", percent_used: 56, resets_at: later(3000) },
        { kind: "extra_tokens", percent_used: 22, resets_at: null, remaining: "残り31億トークン" },
      ]),
      pool("claude-subscription", [
        { kind: "five_hour", percent_used: 19, resets_at: later(180) },
        { kind: "seven_day", percent_used: 92, resets_at: later(1300) },
      ]),
      pool("google-pro", [
        { kind: "five_hour", percent_used: 0, resets_at: later(290) },
        { kind: "seven_day", percent_used: 35.4, resets_at: later(2900) },
      ]),
      pool("chatgpt-subscription", [
        { kind: "seven_day", percent_used: 100, resets_at: later(7000) },
      ]),
    ],
    projects: [
      project(
        "orchard",
        "果樹園のシミュレーション",
        "🍎",
        "pr",
        ["tool:unity"],
        [
          "ゲームに固有でない処理はゲームのリポジトリに書かず、共通ライブラリに置く。迷ったら共通ライブラリに置く",
          sharedRule,
          "画面が変わる PR には、変更前と変更後の画像を載せる",
        ],
      ),
      project("tidepool", "潮だまり", "🐚", "direct", ["tool:unity"], [sharedRule]),
      project("atlas", "Atlas", null, "direct", [], []),
    ],
    archived_projects: [
      {
        id: "lighthouse",
        name: "lighthouse",
        display_name: "灯台",
        emoji: "🔦",
        repo: "sample-team/lighthouse",
        updated_at: ago(90_000),
      },
    ],
    service: {
      ...service,
      last_request_at: ago(210),
      last_github_at: ago(1),
      platform: {
        measured_at: ago(5),
        days: [
          [48384, 900295, 25427],
          [59012, 940727, 34886],
          [86582, 1967081, 53538],
          [107236, 6183146, 77118],
          [101454, 5006525, 106170],
          [74221, 4581840, 86507],
          [32678, 3711386, 37305],
        ].map(([requests, rows_read, rows_written], i) => ({
          date: dayBefore(6 - i),
          requests,
          rows_read,
          rows_written,
        })),
      },
    },
  };
}
const refusals = {
  since: ago(7 * 1440),
  requests: 289,
  reasons: [
    { reason: "unity_slots_full", count: 58, last_at: ago(400) },
    { reason: "muse_not_sent", count: 15, last_at: ago(700) },
    { reason: "Error", count: 5, last_at: ago(9000) },
  ],
};
const runners = {
  hub_url: "https://hub.example.org",
  devices: ["tower", "laptop", "studio"].map((id) => ({
    host: id,
    key_id: "dev_0123456789abcdef",
    enabled: true,
    state: "ready",
    checked_at: ago(0),
    health: {
      root: "ok",
      muse: id === "tower",
      projects: { orchard: id === "tower" ? "missing" : "ok", tidepool: "ok", atlas: "ok" },
    },
  })),
};
const keys = ["tower", "studio"].map((device, i) => ({
  id: `dev_${i}`,
  device,
  role: "runner",
  created_at: ago(5000),
  invitation_expires_at: ago(4900),
  redeemed_at: ago(4950),
  revoked_at: null,
}));

const browser = await launch();
try {
  for (const [name, width, height, colorScheme, empty] of [
    ["desktop", 1440, 900, "light"],
    ["dark", 1440, 900, "dark"],
    ["compact", 1024, 768, "light"],
    ["tablet", 768, 1024, "dark"],
    ["mobile", 390, 844, "dark"],
    ["empty", 1280, 800, "light", true],
  ]) {
    const data = status(empty);
    const sent = [];
    const errors = [];
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme,
      reducedMotion: "reduce",
      timezoneId: "Asia/Tokyo",
    });
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(name, e.message);
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      if (path === "/" || /^\/assets\/[\w.-]+$/.test(path))
        return route.fulfill({ path: join(root, path === "/" ? "index.html" : path) });
      if (request.method() === "POST") {
        sent.push({ path, body: request.postDataJSON() });
        return route.fulfill({ json: { ok: true, skipped: [] } });
      }
      const replies = {
        "/api/status": data,
        "/api/wait": { changed: false },
        "/api/refusals": empty ? { ...refusals, requests: 0, reasons: [] } : refusals,
        "/api/runners": empty ? { ...runners, devices: [] } : runners,
        "/api/connections": empty ? [] : keys,
      };
      if (replies[path]) return route.fulfill({ json: replies[path] });
      errors.push(path);
      return route.fulfill({ status: 404, json: {} });
    });
    const capture = async (suffix) => {
      // 箱の荷物は、入りきらない文字を省略して見せるので除く
      const overflow = await page.evaluate(() =>
        Array.from(document.querySelectorAll("html,.page,.page *,.sidebar,.tab-bar"))
          .filter(
            (el) =>
              !el.closest(".cargo,.sr-only,.rd-reveal,svg") &&
              !el.classList.contains("box") &&
              !el.classList.contains("chain-link") &&
              el.scrollWidth > el.clientWidth + 1 &&
              getComputedStyle(el).display !== "inline",
          )
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      );
      assert.deepEqual(overflow, [], name + suffix + JSON.stringify(overflow));
      const full = await page.evaluate(() => {
        const el = document.querySelector(".page-scroll");
        return el.scrollHeight - el.clientHeight;
      });
      await page.setViewportSize({ width, height: height + full });
      await page.waitForTimeout(150);
      await page.screenshot({ animations: "disabled", path: join(out, `${name}${suffix}.png`) });
      await page.setViewportSize({ width, height });
    };
    await page.goto(`${origin}/`);
    await page.locator('[data-page="overview"]').waitFor();
    await capture("");
    for (const screen of ["machines", "ai", "projects", "quartetto", "settings"]) {
      await page.locator(`nav:visible > [data-nav="${screen}"]`).click();
      await page.locator(`[data-page="${screen}"]`).waitFor();
      await page.waitForLoadState("networkidle");
      await capture(`-${screen}`);
    }
    if (!empty) {
      await page.goto(`${origin}/#/`);
      assert.equal(await page.locator("[data-machine]").count(), 3);
      assert.equal(await page.locator('[data-machine="studio"] .cargo').count(), 4);
      assert.equal(await page.locator('[data-machine="studio"] .box-scale').count(), 1);
      await page.locator('[data-machine="studio"]').click();
      await page.locator('[data-page="machines"] .heavy-row').first().waitFor();
      await page.waitForLoadState("networkidle");
      await capture("-machine");
      await page.getByRole("switch", { name: "studio を有効にする" }).click();
      await page.getByRole("button", { name: "studio の同時実行数を増やす" }).click();
      assert.deepEqual(sent.splice(0), [
        { path: "/api/hosts/studio/settings", body: { enabled: false, max_concurrency: 4 } },
        { path: "/api/hosts/studio/settings", body: { enabled: false, max_concurrency: 5 } },
      ]);
      await page.goto(`${origin}/#/projects/orchard`);
      const sheet = page.locator('.project-sheet[data-project="orchard"]');
      await sheet.waitFor();
      await capture("-project");
      // 規則を並べ替え、共通の規則を直して、1 度に保存する
      const grip = sheet.getByRole("button", { name: /規則 1 の順番/ });
      await sheet.locator(".rules li").nth(1).scrollIntoViewIfNeeded();
      const [from, to] = [
        await grip.boundingBox(),
        await sheet.locator(".rules li").nth(1).boundingBox(),
      ];
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2, to.y + to.height - 4, { steps: 8 });
      await page.mouse.up();
      await sheet.getByRole("button", { name: "規則 1 を編集" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox", { name: "内容" }).fill("求められた範囲だけを作る");
      await page.waitForTimeout(300);
      await page.screenshot({ animations: "disabled", path: join(out, `${name}-rule.png`) });
      await dialog.getByRole("button", { name: "2 件に適用" }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.screenshot({ animations: "disabled", path: join(out, `${name}-unsaved.png`) });
      await sheet.getByRole("button", { name: "保存", exact: true }).click();
      await page.getByText("保存しました").waitFor();
      const [{ path, body }] = sent.splice(0);
      assert.equal(path, "/api/projects/settings");
      assert.deepEqual(body.shared_rules, [
        { from: sharedRule, to: "求められた範囲だけを作る", projects: ["tidepool"] },
      ]);
      assert.deepEqual(
        body.brief_rules.map((r) => r.slice(0, 6)),
        ["求められた範", "ゲームに固有", "画面が変わる"],
      );
      await page.goto(`${origin}/#/projects/%2B`);
      await page.getByRole("textbox", { name: "リポジトリ" }).waitFor();
      await capture("-project-new");
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log("OK", name);
  }
} finally {
  await browser.close();
}
