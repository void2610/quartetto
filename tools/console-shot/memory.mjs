// 記憶の画面を試験用のデータで撮り、手本 (Memory.dc.html) の同じ状態と並べた画像を作る。
// 使い方: pnpm --filter @quartetto/console build の後に node tools/console-shot/memory.mjs <出力フォルダ>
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

// "12/3 16:54" (日本時間) を ISO に
const jst = (text) => {
  const [md, hm] = text.split(" ");
  const [mo, d] = md.split("/").map(Number);
  const [h, mi] = hm.split(":").map(Number);
  return new Date(Date.UTC(2026, mo - 1, d, h - 9, mi)).toISOString();
};
const project = (id, name, repo, display_name) => ({
  id,
  name,
  repo,
  display_name,
  config: {},
  status: "active",
  created_at: jst("11/1 00:00"),
  updated_at: jst("11/1 00:00"),
});
const mem = (id, date, kind, content, extra = {}) => ({
  id,
  scope: "global",
  kind,
  content,
  source_kind: "human",
  quote: null,
  status: "active",
  supersedes: null,
  created_at: jst(date),
  ...extra,
});

// 手本の renderVals と同じ中身
const memories = [
  mem(
    "mem_judge_new",
    "12/3 16:54",
    "lesson",
    "「判断」と「作業」を分ける。判断（選ぶ・決める・可否を返す）は判断のカードだけで出す。作業（人の手でしかできないこと）だけを、タスクの作業待ちで出す。",
    { quote: "「判断」と「作業」を区別しろ" },
  ),
  mem(
    "mem_symptom",
    "12/3 16:35",
    "lesson",
    "人間の言った症状は、そのままの言葉でタスクと指示書に書く。原因の見当から症状を狭めたり言い換えたりしない。",
  ),
  mem(
    "mem_judge_old",
    "12/3 13:09",
    "lesson",
    "あなた待ち（判断待ち）は人間の時間と判断を奪う一番重い行為。…判断待ちにしてよいのは、人間にしかできない理由（人がその場で通す認証、人の手の操作、一次情報で決まらない好みや方針）があるものだけ。",
    { quote: "作業待ちに上げるのをもっと難しくしろ。作業待ちは俺の時間と判断を奪う最も重い行為だ" },
  ),
  mem(
    "mem_win01",
    "12/3 12:32",
    "fact",
    "人間は日中、win01（家の Windows）の前にいないので触れない。win01 での人の手が要る作業は夜にまとめて頼む。",
  ),
  mem(
    "mem_unity",
    "12/3 09:27",
    "lesson",
    "Unity などのプロセスを閉じてよいかは、誰が開いたかではなく、いま作業に使われているかで決める。人間が操作中（その Mac の最後の操作が数分以内でそのアプリが前面）か、Worker の lease がそのフォルダで動いているなら閉じない。膨らんでも知らせるだけにする。",
    { quote: "開いたかどうかは関係ない。今作業しているかいなかだ", supersedes: "mem_unity_old" },
  ),
  mem(
    "mem_unity_old",
    "12/3 09:25",
    "lesson",
    "人間が開いたプロセス（起動の引数に Quartetto の印が無い Unity など）は、Conductor も Worker も閉じない。閉じる前に必ず起動の引数で誰が開いたかを確かめる。",
    { status: "superseded" },
  ),
  mem(
    "mem_merge",
    "12/2 13:52",
    "decision",
    "PR のマージは人間が行う。Conductor はマージしない。",
    {
      supersedes: "mem_merge_old",
    },
  ),
  mem(
    "mem_merge_old",
    "12/2 13:45",
    "decision",
    "Conductor は作業をマージまで片付け、人間に「マージしてください」と回さない。",
    { status: "superseded" },
  ),
  mem(
    "mem_color_ci",
    "12/3 17:09",
    "fact",
    "色の日記の CI は、PR でも決まったフォルダの変更でしか自動で走らない。シナリオだけの PR は手で走らせる。",
    { scope: "color-journal", source_kind: "system" },
  ),
  mem(
    "mem_color_format",
    "11/30 03:21",
    "decision",
    "Format の CI が落ちるのは正常で、特別扱いしない。PR の CI は EditMode と PlayMode のテストで判断する。",
    { scope: "color-journal", supersedes: "mem_color_format_old" },
  ),
  mem(
    "mem_color_format_old",
    "11/30 03:19",
    "decision",
    "色の日記の Format の CI が落ちるのは正常。直さず、人間に聞かない。",
    { scope: "color-journal", status: "superseded" },
  ),
  mem(
    "mem_o1",
    "12/3 16:54",
    "lesson",
    "「判断」と「作業」を分ける。判断は判断のカードだけで出す。",
  ),
  mem("mem_o2", "12/3 16:54", "lesson", "人間に可否や選択を求めるときは、必ず判断のカードで出す。"),
  mem(
    "mem_o3",
    "12/3 13:09",
    "lesson",
    "あなた待ち（判断待ち）は人間の時間と判断を奪う一番重い行為。",
  ),
  mem(
    "mem_o4",
    "12/2 10:16",
    "lesson",
    "判断のカードは短くする。短い問いと、選ぶと何が変わるかの1行だけ。",
  ),
  mem(
    "mem_o5",
    "11/29 19:05",
    "lesson",
    "判断は1件ずつ、選択肢つきのカードで聞き、自由記述もできるようにする。",
  ),
  mem("mem_e1", "11/29 15:05", "fact", "直前の提案や質問に対して肯定・承認の意思を示した。", {
    quote: "はい",
    source_kind: "system",
  }),
  mem("mem_e2", "11/29 14:27", "fact", "話者が指している事項を最優先にすると決めた発言。", {
    quote: "それが最優先",
    source_kind: "system",
  }),
  mem("mem_e3", "12/3 16:02", "fact", "提示された案で確定することを決定した。", {
    quote: "それで確定",
    source_kind: "system",
  }),
  mem("mem_rec_old", "12/1 10:00", "preference", "判断のカードにはおすすめの選択肢を付ける。"),
  mem("mem_rec_new", "12/3 11:00", "preference", "判断のカードにおすすめは付けない。"),
];
const review = (id, kind, title, why, memory_ids, proposal, min) => ({
  id,
  kind,
  scope: "global",
  title,
  why,
  memory_ids,
  proposal,
  created_at: jst(`12/3 17:${String(min).padStart(2, "0")}`),
});
const memoryData = {
  memories,
  reviews: [
    review(
      "mrv_conflict",
      "conflict",
      "判断を作業待ちに出してよいか（判断と作業を分ける）",
      "何が逆か: 好みや方針の判断を、作業待ちに出してよいか。古い方は「よい」、新しい方は「判断はカードだけで出す」。",
      ["mem_judge_old", "mem_judge_new"],
      "人間に回すものは「判断」と「作業」に分ける。判断（選ぶ・決める・可否を返す）は判断のカードだけで出し、作業（人の手でしかできないこと）だけを作業待ちで出す。どちらも人間の時間を奪う一番重い行為なので、おすすめがあるなら自分で決めて進める。",
      10,
    ),
    review(
      "mrv_conflict2",
      "conflict",
      "判断のカードに、おすすめの選択肢を付けるか",
      "何が逆か: おすすめを付けるか。",
      ["mem_rec_old", "mem_rec_new"],
      null,
      11,
    ),
    review(
      "mrv_overlap",
      "overlap",
      "判断のカードについての教訓 5 件",
      "どれも「人間に判断を求めるときの出し方」の話です。まとめた文は整理役の案で、違うときは「自分で書く」で指示します。",
      ["mem_o1", "mem_o2", "mem_o3", "mem_o4", "mem_o5"],
      "人間に回すものは「判断」と「作業」に分ける。判断（選ぶ・決める・可否を返す）は、1件ずつ短い判断のカード（短い問いと、選ぶと何が変わるかの1行の選択肢。自由記述も可）で出し、おすすめは付けない。作業（人の手でしかできないこと）だけを作業待ちで出す。どちらも人間の時間を奪う一番重い行為なので、おすすめがあるなら自分で決めて進める。",
      12,
    ),
    review(
      "mrv_stale",
      "stale",
      "win01 にだけ当てはめていた日中の決まり",
      "12/4 に「日中触れないのは他のマシンも同じ」と言われ、どのマシンにも当てはまる決まりが別にできました。この記憶は win01 だけに限った古い形です。",
      ["mem_win01"],
      null,
      13,
    ),
    review(
      "mrv_empty",
      "empty",
      "自動の記録 3 件（「はい」など）",
      "会話から自動で拾った記録で、何に「はい」と言ったのかが残っていません。Conductor が読んでも使えません。",
      ["mem_e1", "mem_e2", "mem_e3"],
      null,
      14,
    ),
  ],
  waiting: [
    {
      id: "mrv_wait_inst",
      kind: "instruction",
      title: "記憶への指示",
      instruction: "win01 の記憶は、夜にまとめて頼む作業の一覧と一緒に持っておいて",
      memory_ids: ["mem_win01"],
      answered_at: jst("12/3 17:20"),
    },
    {
      id: "mrv_wait_free",
      kind: "conflict",
      title: "PR のマージを誰がするか",
      instruction: "マージは人間がする方に合わせて、古い方は外して",
      memory_ids: ["mem_merge_old", "mem_merge"],
      answered_at: jst("12/3 17:05"),
    },
  ],
};
// 開いたパネルの「整理役に送った指示」を出すときだけ、開く記憶への指示を足す (手本の detail.sent)
const memoryDataWithSent = {
  ...memoryData,
  waiting: [
    {
      id: "mrv_wait_unity",
      kind: "instruction",
      title: "記憶への指示",
      instruction:
        "人間が操作中かの見分け方（その Mac の最後の操作が数分以内で、そのアプリが前面）を、最初の文に入れて",
      memory_ids: ["mem_unity"],
      answered_at: jst("12/4 10:40"),
    },
    ...memoryData.waiting,
  ],
};
const snapshot = {
  summary: {},
  agenda: [],
  decided_agenda: [],
  tasks: [],
  leases: [],
  prs: [],
  events: [],
  conversation: [],
  conductor: null,
  projects: [
    project("color", "color", "sample-team-org/color-journal", "色の日記"),
    project("particle", "particle", "sample-team/particle", "森の庭"),
    project("input-lab", "InputLab", "sample-team/input-lab", null),
    project("quartetto", "quartetto", "sample-team/quartetto", null),
    project("garden", "garden", "sample-team/garden", "庭小人"),
  ],
  executors: [],
  pools: [],
  memory_review_count: memoryData.reviews.length,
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

async function routeApi(page, memory = memoryData) {
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/snapshot") return route.fulfill({ json: snapshot });
    if (url.pathname === "/api/memory") return route.fulfill({ json: memory });
    // 待ち受けは返さずに保つ (変化なし)
    if (url.pathname === "/api/wait") return undefined;
    return route.fulfill({ status: 404, json: {} });
  });
}

// 手本の x-dc を、sc-if・sc-for・{{ }} だけ解いて描く (キャンバスの support.js の代わり)
const dcSource = readFileSync(join(root, "docs/design/console/Memory.dc.html"), "utf8");
const template = dcSource.slice(dcSource.indexOf("<x-dc>") + 6, dcSource.indexOf("</x-dc>"));
const script = dcSource.slice(
  dcSource.indexOf("class Component"),
  dcSource.lastIndexOf("</script>"),
);
async function renderDesign(page, props, state) {
  await page.setContent(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"></body></html>',
  );
  await page.evaluate(
    ({ template, script, props, state }) => {
      class DCLogic {
        constructor(p) {
          this.props = p;
          this.state = state;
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
          else node.setAttribute(a.name, fill(a.value, scope));
        }
        const kids = [...node.childNodes].flatMap((c) => walk(c, scope));
        node.replaceChildren(...kids);
        return [node];
      };
      const out = [...holder.childNodes].flatMap((c) => walk(c, vals));
      document.body.append(...out);
    },
    { template, script, props, state: state ?? null },
  );
  await page.waitForTimeout(600);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

async function consoleShot({ name, dark = false, phone = false, sent = false, after }) {
  const ctx = await browser.newContext(
    phone
      ? { ...devices["iPhone 13"], colorScheme: dark ? "dark" : "light" }
      : { ...desktop, colorScheme: dark ? "dark" : "light" },
  );
  const page = await ctx.newPage();
  await routeApi(page, sent ? memoryDataWithSent : memoryData);
  await page.goto(`${BASE}/#/memory`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-memory-screen] .mem-card", { state: "attached" });
  await page.waitForTimeout(500);
  if (after) await after(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => document.fonts.ready);
  const shotPath = join(outDir, `${name}-console.png`);
  await page.screenshot({ path: shotPath, timeout: 180_000 });
  await ctx.close();
  return shotPath;
}

async function design({ name, props, state, phone = false, after }) {
  const ctx = await browser.newContext(phone ? { ...devices["iPhone 13"] } : desktop);
  const page = await ctx.newPage();
  await renderDesign(page, { ...props, phone }, state);
  if (after) await after(page);
  // 手本は Google Fonts の Noto Sans JP を引くので、揃うまで待つ (回線が遅いと既定の30秒を超える)
  await page.evaluate(() => document.fonts.ready);
  const shotPath = join(outDir, `${name}-design.png`);
  await page.screenshot({ path: shotPath, timeout: 180_000 });
  await ctx.close();
  return shotPath;
}

async function sideBySide(name, left, right, phone) {
  const w = phone ? 390 : 720;
  const ctx = await browser.newContext({
    viewport: { width: w * 2 + 48, height: 600 },
    deviceScaleFactor: phone ? 1 : 2,
  });
  const page = await ctx.newPage();
  const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
  await page.setContent(`<!doctype html><body style="margin:0;background:#888;font:14px system-ui">
    <div style="display:flex;gap:16px;padding:16px;align-items:flex-start">
      <figure style="margin:0"><figcaption style="color:#fff;padding:4px 0">手本 (Memory.dc.html)</figcaption><img src="${img(left)}" style="width:${w}px;display:block"></figure>
      <figure style="margin:0"><figcaption style="color:#fff;padding:4px 0">Console</figcaption><img src="${img(right)}" style="width:${w}px;display:block"></figure>
    </div></body>`);
  await page.waitForTimeout(200);
  await page
    .locator("body > div")
    .screenshot({ path: join(outDir, `${name}.png`), timeout: 180_000 });
  await ctx.close();
}

const pickRest = (title) => async (page) => {
  await page.locator(".mem-rest button", { hasText: title }).click();
};
const pickChoice = (key) => async (page) => {
  await page.locator(`[data-review-choice="${key}"]`).click();
};
const pickTab = (key) => async (page) => {
  await page.locator(`[data-memory-tab="${key}"]`).click();
};
const openAdd = async (page) => {
  await page.locator("[data-memory-add-open]").click();
};
const openRowMenu = async (page) => {
  await page.locator('[data-memory-row="mem_symptom"]').click({ button: "right" });
};
const openDetail = async (page) => {
  await page.locator('[data-memory-row="mem_unity"]').click();
};

// デスクトップは並べる形 (手本の layout=split)、スマホは見直し・すべて・置き換え済みのタブ
const cases = [
  { name: "split-conflict", props: { card: "conflict" } },
  {
    name: "split-overlap",
    props: { card: "overlap" },
    after: pickRest("判断のカードについての教訓"),
  },
  { name: "split-empty", props: { card: "empty" }, after: pickRest("自動の記録") },
  { name: "split-stale", props: { card: "stale" }, after: pickRest("win01 にだけ") },
  {
    name: "split-merge",
    props: { card: "conflict" },
    state: { pick: { conflict: 2 } },
    after: pickChoice("merge"),
  },
  { name: "split-free", props: { card: "conflict", free: true }, after: pickChoice("free") },
  { name: "detail", props: { detail: true }, sent: true, after: openDetail },
  { name: "add", props: { add: true }, after: openAdd },
  { name: "menu", props: { menu: true }, after: openRowMenu },
  { name: "dark", props: { dark: true }, dark: true },
  {
    name: "dark-detail",
    props: { dark: true, detail: true },
    dark: true,
    sent: true,
    after: openDetail,
  },
  { name: "phone-review", props: {}, phone: true },
  { name: "phone-stale", props: { card: "stale" }, phone: true, after: pickRest("win01 にだけ") },
  { name: "phone-all", props: { tab: "all" }, phone: true, after: pickTab("all") },
  {
    name: "phone-detail",
    props: { tab: "all", detail: true },
    phone: true,
    sent: true,
    after: async (page) => {
      await pickTab("all")(page);
      await openDetail(page);
      // スマホのシートでは送った指示が下に隠れるので、そこまで送る
      await page.locator('[aria-label="整理役に送った指示"]').scrollIntoViewIfNeeded();
    },
  },
];
for (const c of cases) {
  const d = await design({
    name: c.name,
    props: c.props,
    state: c.state,
    phone: c.phone,
    after: c.designAfter,
  });
  const k = await consoleShot({
    name: c.name,
    dark: c.dark,
    phone: c.phone,
    sent: c.sent,
    after: c.after,
  });
  await sideBySide(c.name, d, k, c.phone);
  console.log("撮った:", c.name);
}
await browser.close();
server.close();
