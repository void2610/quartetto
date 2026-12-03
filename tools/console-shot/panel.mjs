// 作業パネルを試験用の snapshot で撮り、手本 (WorkPanel.dc.html) の同じ状態と並べた画像を作る。
// 使い方: pnpm --filter @quartetto/console build の後に node tools/console-shot/panel.mjs <出力フォルダ>
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";

// playwright-core は tools/qt-muse の依存を借りる
const require = createRequire(new URL("../qt-muse/package.json", import.meta.url));
const { chromium, devices } = require("playwright-core");
const root = new URL("../../", import.meta.url).pathname;
const outDir = process.argv[2];
if (!outDir) throw new Error("撮った画像を置くフォルダを渡す");
await mkdir(outDir, { recursive: true });

const now = Date.now();
const ago = (min) => new Date(now - min * 60_000).toISOString();
const jstToday = (hm) => {
  const [h, m] = hm.split(":").map(Number);
  const d = new Date(now + 9 * 3_600_000);
  d.setUTCHours(h, m, 0, 0);
  return new Date(d.getTime() - 9 * 3_600_000).toISOString();
};

// 手本の renderVals と同じ中身の試験用 snapshot
const task = (id, project_id, title, status, extra = {}) => ({
  id,
  project_id,
  parent_id: null,
  title,
  status,
  notes: "",
  data: {},
  created_at: ago(300),
  updated_at: ago(0),
  ...extra,
});
const lease = (id, executor_id, project_id, task_id, activity_text, lastMin, extra = {}) => ({
  id,
  executor_id,
  project_id,
  task_id,
  status: "active",
  external_ref: {},
  acquired_at: ago(lastMin + 10),
  updated_at: ago(lastMin),
  latest_worker_status: "working",
  latest_worker_status_at: ago(lastMin),
  activity_text,
  last_activity_at: ago(lastMin),
  ...extra,
});
const project = (id, name, repo) => ({
  id,
  name,
  repo,
  config: {},
  status: "active",
  created_at: ago(9999),
  updated_at: ago(9999),
});
const executor = (id, kind, name) => ({
  id,
  kind,
  name,
  pool_id: null,
  capabilities: [],
  max_concurrency: 2,
  config: {},
  enabled: true,
  active: 1,
  created_at: ago(9999),
  updated_at: ago(9999),
  ssh_host: null,
  agent_connected: null,
});
const pr = (id, ref, state, title, extra = {}) => ({
  id,
  ref,
  state,
  task_id: null,
  lease_id: null,
  task_title: null,
  project_id: "color",
  project_repo: "sample-team-org/color-journal",
  updated_at: ago(30),
  title,
  url: `https://github.com/${ref.replace("#", "/pull/")}`,
  draft: false,
  ci: null,
  ...extra,
});
const prEvent = (seq, taskId, num, min) => ({
  seq,
  task_id: taskId,
  lease_id: null,
  type: "artifact",
  payload: { kind: "pr", ref: `sample-team/quartetto#${num}`, from: "approved", to: "merged" },
  created_at: ago(min),
});
const statusEvent = (seq, taskId, state, min) => ({
  seq,
  task_id: taskId,
  lease_id: null,
  type: "worker.status",
  payload: { state },
  created_at: ago(min),
});
const snapshot = {
  summary: {},
  agenda: [],
  decided_agenda: [],
  tasks: [
    task("tsk_wait", "quartetto", "win01 を Quartetto の Worker の実行先にする", "waiting", {
      data: {
        waiting_on: "human",
        human_action:
          "win01 で claude にログインしてください（ssh -p 2222 user@win01 で claude を起動し、/login）。",
      },
    }),
    task("tsk_run1", "quartetto", "Console の作業パネルを設計し直す", "in_progress"),
    task("tsk_run2", "particle", "森の庭の発見の記録の一覧の字の大きさをそろえる", "in_progress"),
    task("tsk_stall", "color", "色の日記のエム一日目のシナリオの9件の直し", "in_progress"),
    task("tsk_intr", "quartetto", "Console の作業パネルを1から設計し直す", "interrupted"),
    task("tsk_mac01", "color", "エム一日目の9件の直し", "done"),
    task("tsk_m2", "particle", "スマホで音が鳴り始めるようにする", "done"),
    task("tsk_m3", "quartetto", "CI を win01 のランナーに移す", "done"),
  ],
  leases: [
    lease(
      "lse_run1",
      "conductor",
      "quartetto",
      "tsk_run1",
      "デザインのキャンバスに案を描いています",
      1,
    ),
    lease(
      "lse_run2",
      "muse",
      "particle",
      "tsk_run2",
      "撮った画像で、4件とも読めるかを確かめています",
      4,
    ),
    lease("lse_stall", "muse", "color", "tsk_stall", "シナリオを直しています", 40, {
      external_ref: { task_url: "https://example.com/muse/task" },
    }),
  ],
  prs: [
    pr(
      "art_373",
      "sample-team-org/color-journal#373",
      "open",
      "test: UI モンキーテストを実装 (森の庭の MonkeyCommands を範に移植)",
    ),
    pr(
      "art_370",
      "sample-team-org/color-journal#370",
      "open",
      "設定にキーマップ2種 (ノベル向け / PCゲーム向け) を追加",
      { ci: "passed" },
    ),
  ],
  events: [
    prEvent(9, "tsk_mac01", 422, 45),
    statusEvent(8, "tsk_mac01", "finished", 45),
    {
      seq: 7,
      task_id: "tsk_m2",
      lease_id: null,
      type: "lease.released",
      payload: {},
      created_at: ago(60),
    },
    prEvent(6, "tsk_m2", 421, 61),
    statusEvent(5, "tsk_m2", "finished", 62),
    prEvent(4, "tsk_m3", 420, 63),
    statusEvent(3, "tsk_m3", "finished", 64),
    statusEvent(2, "tsk_run1", "working", 70),
    statusEvent(1, "tsk_run2", "working", 80),
    {
      seq: 0,
      task_id: "tsk_run2",
      lease_id: null,
      type: "lease.acquired",
      payload: { executor_id: "muse" },
      created_at: ago(90),
    },
    {
      seq: -1,
      task_id: "tsk_run1",
      lease_id: null,
      type: "lease.acquired",
      payload: { executor_id: "conductor" },
      created_at: ago(100),
    },
  ],
  conversation: [],
  conductor: {
    id: "conductor",
    state: "working",
    session_id: "s",
    turn_started_at: jstToday("15:03"),
    turn_completed_at: null,
    heartbeat_at: ago(0),
    updated_at: ago(0),
  },
  projects: [
    project("quartetto", "Quartetto", "sample-team/quartetto"),
    project("particle", "森の庭", "sample-team/particle"),
    project("color", "色の日記", "sample-team-org/color-journal"),
  ],
  executors: [executor("conductor", "claude-local", "Conductor"), executor("muse", "muse", "Muse")],
  pools: [],
};

// ビルドした Console を配る (API は Playwright が差し替える)
const pub = join(root, "apps/console/public");
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const server = createServer((req, res) => {
  const path = req.url.split("?")[0];
  let file = join(pub, path === "/" ? "index.html" : path);
  let body;
  try {
    body = readFileSync(file);
  } catch {
    file = join(pub, "index.html");
    body = readFileSync(file);
  }
  res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
  res.end(body);
});
await new Promise((r) => server.listen(0, r));
const BASE = `http://localhost:${server.address().port}`;

async function routeApi(page) {
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/snapshot") return route.fulfill({ json: snapshot });
    // 待ち受けは返さずに保つ (変化なし)
    if (url.pathname === "/api/wait") return undefined;
    if (url.pathname === "/api/messages") return route.fulfill({ json: { ok: true } });
    return route.fulfill({ status: 404, json: {} });
  });
}

// 手本の x-dc を、sc-if・sc-for・{{ }} だけ解いて描く (キャンバスの support.js の代わり)
const dcSource = readFileSync(join(root, "docs/design/console/WorkPanel.dc.html"), "utf8");
const template = dcSource.slice(dcSource.indexOf("<x-dc>") + 6, dcSource.indexOf("</x-dc>"));
const script = dcSource.slice(
  dcSource.indexOf("class Component"),
  dcSource.lastIndexOf("</script>"),
);
async function renderDesign(page, props) {
  await page.setContent(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"></body></html>',
  );
  await page.evaluate(
    ({ template, script, props }) => {
      class DCLogic {
        constructor(p) {
          this.props = p;
          this.state = null;
        }
        setState() {}
      }
      const Component = new Function("DCLogic", `${script}; return Component;`)(DCLogic);
      const vals = new Component(props).renderVals();
      const holder = document.createElement("div");
      holder.innerHTML = template;
      const evalIn = (expr, scope) =>
        new Function(...Object.keys(scope), `return (${expr});`)(...Object.values(scope));
      const fill = (text, scope) =>
        text.replace(/\{\{\s*([\s\S]+?)\s*\}\}/g, (_, e) => {
          const v = evalIn(e, scope);
          return typeof v === "function" ? "" : String(v);
        });
      const expr = (attr) => attr.replace(/^\{\{\s*|\s*\}\}$/g, "");
      const walk = (node, scope) => {
        if (node.nodeType === 3) {
          node.textContent = fill(node.textContent, scope);
          return [node];
        }
        if (node.nodeType !== 1) return [node];
        const tag = node.tagName.toLowerCase();
        if (tag === "sc-if") {
          if (!evalIn(expr(node.getAttribute("value")), scope)) return [];
          return [...node.childNodes].flatMap((c) => walk(c, scope));
        }
        if (tag === "sc-for") {
          const list = evalIn(expr(node.getAttribute("list")), scope) ?? [];
          const as = node.getAttribute("as");
          return list.flatMap((item) =>
            [...node.childNodes].flatMap((c) => walk(c.cloneNode(true), { ...scope, [as]: item })),
          );
        }
        if (tag === "helmet") return [node];
        for (const a of [...node.attributes]) {
          if (a.name === "onclick" || a.name.startsWith("hint-")) node.removeAttribute(a.name);
          else if (a.name === "defaultvalue") {
            node.textContent = fill(a.value, scope);
            node.removeAttribute(a.name);
          } else node.setAttribute(a.name, fill(a.value, scope));
        }
        const kids = [...node.childNodes].flatMap((c) => walk(c, scope));
        node.replaceChildren(...kids);
        return [node];
      };
      const out = [...holder.childNodes].flatMap((c) => walk(c, vals));
      document.body.append(...out);
    },
    { template, script, props },
  );
  await page.waitForTimeout(400);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });

async function consolePanel({ name, dark = false, phone = false, after }) {
  const ctx = await browser.newContext(
    phone
      ? { ...devices["iPhone 13"], colorScheme: dark ? "dark" : "light" }
      : {
          viewport: { width: 1280, height: 900 },
          deviceScaleFactor: 2,
          colorScheme: dark ? "dark" : "light",
        },
  );
  const page = await ctx.newPage();
  await routeApi(page);
  await page.goto(`${BASE}/#/conductor`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-panel-tab]", { state: "attached" });
  await page.waitForTimeout(600);
  let panel = page.locator("aside[data-panel]");
  if (phone) {
    await page.click('button[aria-label*="作業パネル"]');
    await page.waitForTimeout(700);
    panel = page.locator(".panel-sheet");
  }
  if (after) await after(page, panel);
  await page.waitForTimeout(500);
  const shotPath = join(outDir, `${name}-console.png`);
  if (phone) await page.screenshot({ path: shotPath });
  else await panel.screenshot({ path: shotPath });
  await page.screenshot({ path: join(outDir, `${name}-console-full.png`) });
  await ctx.close();
  return shotPath;
}

async function design({ name, props, phone = false }) {
  const ctx = await browser.newContext(
    phone
      ? { ...devices["iPhone 13"], colorScheme: props.dark ? "dark" : "light" }
      : { viewport: { width: 360, height: 900 }, deviceScaleFactor: 2 },
  );
  const page = await ctx.newPage();
  await renderDesign(page, { ...props, phone });
  const shotPath = join(outDir, `${name}-design.png`);
  if (phone) await page.screenshot({ path: shotPath });
  else await page.locator("aside").screenshot({ path: shotPath });
  await ctx.close();
  return shotPath;
}

async function sideBySide(name, left, right) {
  const ctx = await browser.newContext({
    viewport: { width: 1000, height: 1000 },
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
  await page.setContent(`<!doctype html><body style="margin:0;background:#888;font:14px system-ui">
    <div style="display:flex;gap:16px;padding:16px;align-items:flex-start">
      <figure style="margin:0"><figcaption style="color:#fff;padding:4px 0">手本 (WorkPanel.dc.html)</figcaption><img src="${img(left)}" style="width:360px;display:block"></figure>
      <figure style="margin:0"><figcaption style="color:#fff;padding:4px 0">Console</figcaption><img src="${img(right)}" style="width:360px;display:block"></figure>
    </div></body>`);
  await page.waitForTimeout(200);
  await page.locator("body > div").screenshot({ path: join(outDir, `${name}.png`) });
  await ctx.close();
}

const pickTab = (key) => async (page, panel) => {
  await panel.locator(`[data-panel-tab="${key}"]`).click();
};
const openReply = async (page, panel) => {
  await panel.locator('[data-action="task-note-open"]').first().click();
  await panel.locator("textarea[data-task-note-input]").fill("ログインしました。");
};
const sendReply = async (page, panel) => {
  await openReply(page, panel);
  await panel.locator('[data-action="task-note"]').click();
  await page.waitForTimeout(600);
};
const openStalledMenu = async (page, panel) => {
  await panel.locator('[data-stalled-row="stalled"] button[aria-label="その他の操作"]').click();
};

const cases = [
  { name: "waiting", props: { tab: "waiting" } },
  { name: "running", props: { tab: "running" }, after: pickTab("running") },
  { name: "recent", props: { tab: "recent" }, after: pickTab("recent") },
  { name: "reply-open", props: { reply: "open" }, after: openReply },
  { name: "reply-sent", props: { reply: "sent" }, after: sendReply },
  { name: "stalled-menu", props: { menu: "stalled" }, after: openStalledMenu },
  { name: "dark", props: { dark: true }, dark: true },
  { name: "phone", props: {}, phone: true },
];
for (const c of cases) {
  const d = await design({ name: c.name, props: c.props, phone: c.phone });
  const k = await consolePanel({ name: c.name, dark: c.dark, phone: c.phone, after: c.after });
  await sideBySide(c.name, d, k);
  console.log("撮った:", c.name);
}
await browser.close();
server.close();
