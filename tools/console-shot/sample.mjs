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
const dates = { created_at: ago(90), updated_at: ago(3) };
const stoppedId = "tsk_0000000000000005";
const taskId = "tsk_0000000000000001";

function snapshot(empty) {
  const base = {
    summary: {
      tasks_by_status: {},
      active_leases: [],
      pools: [],
      prs_needing_attention: [],
    },
    projects: [],
    tasks: [],
    leases: [],
    agents: [],
    hosts: [],
    pools: [],
    providers: [],
    prs: [],
    events: [],
  };
  if (empty) return base;
  const task = {
    ...dates,
    id: taskId,
    title: "検索結果の絞り込みを実装する",
    project_id: "atlas",
    parent_id: null,
    status: "in_progress",
    notes: "",
    data: {
      goal: [
        "検索結果を、更新日と担当で絞り込めるようにする。",
        "",
        "- 条件を変えたら、一覧をその場で更新する",
        "- 条件は URL に残し、共有しても同じ結果になるようにする",
        "- 該当が無いときは、条件を外す操作を案内する",
      ].join("\n"),
      acceptance: ["キーボードだけで条件を選べる", "狭い画面でも条件が隠れない"],
    },
  };
  const last = (kind, extra) => ({
    kind,
    status: "finished",
    reason: null,
    report_status: "done",
    summary: null,
    ...extra,
  });
  const done = (n, title, project, minutes, kind, summary) => ({
    ...task,
    id: `tsk_00000000000001${n}`,
    title,
    project_id: project,
    status: "done",
    data: {},
    updated_at: ago(minutes),
    last_start: last(kind, { summary }),
  });
  const pr = (n, repo, title, minutes, extra = {}) => ({
    ...dates,
    id: `art_${n}`,
    ref: `example/${repo}#${n}`,
    title,
    project_id: repo,
    project_repo: `example/${repo}`,
    state: "open",
    draft: false,
    ci: "passed",
    task_title: null,
    task_id: null,
    lease_id: null,
    url: `https://github.com/example/${repo}/pull/${n}`,
    updated_at: ago(minutes),
    ...extra,
  });
  const lease = {
    ...dates,
    id: "lse_0000000000000001",
    agent_id: "codex",
    host_id: "lab",
    project_id: "atlas",
    task_id: taskId,
    status: "active",
    acquired_at: ago(42),
    external_ref: {},
    latest_worker_status: "working",
    latest_worker_status_at: ago(9),
    activity_text: "検索条件を変更したときの表示をテスト中",
    last_activity_at: ago(2),
    instruction_closed: false,
  };
  return {
    ...base,
    projects: ["Atlas", "Orchard", "Toolbox"].map((name, i) => ({
      ...dates,
      id: name.toLowerCase(),
      name,
      emoji: ["🧭", "🍎", null][i],
      repo: `example/${name.toLowerCase()}`,
      sort_order: i,
      config: {},
      status: "active",
    })),
    hosts: ["Studio Mac", "Build Server", "Notebook"].map((name, i) => ({
      ...dates,
      id: ["lab", "build", "mobile"][i],
      name,
      start: "relay",
      labels: [i === 1 ? "os:linux" : "os:macos", "tool:codex", "tool:claude"],
      max_concurrency: i === 0 ? 4 : 2,
      config: {},
      labels_reported_at: ago(2),
      one_lease_per_project: true,
      enabled: true,
      sort_order: i,
      active: i === 2 ? 0 : 1,
      connected: i !== 2,
    })),
    agents: ["Codex", "Claude Code", "Muse"].map((name, i) => ({
      ...dates,
      id: ["codex", "claude", "muse"][i],
      name,
      kind: ["codex", "claude", "muse"][i],
      pool_id: i === 1 ? "claude-subscription" : null,
      enabled: true,
      active: i === 2 ? 0 : 1,
      max_concurrency: 2,
      needs: [],
      abilities: ["coding"],
      config: {},
      sort_order: i,
      fit_host_ids: ["lab", "build"],
      is_primary: i === 0,
    })),
    pools: [
      ...["codex", "muse"].map((id, i) => ({
        ...dates,
        id: i ? "muse-subscription" : "chatgpt-subscription",
        description: i ? "Muse" : "ChatGPT",
        capacity: null,
        paused_until: null,
        active: 0,
        usage: {
          measured_at: ago(1),
          windows: [
            { kind: "five_hour", percent_used: i ? 12 : 100, resets_at: ago(-200) },
            { kind: "seven_day", percent_used: i ? 41 : 76, resets_at: ago(-5000) },
          ],
        },
      })),
      {
        ...dates,
        id: "claude-subscription",
        description: "Claude",
        capacity: 3,
        paused_until: null,
        active: 1,
        usage: {
          measured_at: ago(1),
          windows: [
            { kind: "five_hour", percent_used: 32, resets_at: ago(-124) },
            { kind: "seven_day", percent_used: 58, resets_at: ago(-3563) },
          ],
        },
      },
    ],
    tasks: [
      task,
      {
        ...task,
        id: "tsk_0000000000000003",
        title: "画像の変換処理を高速化する",
        project_id: "orchard",
      },
      {
        ...task,
        id: "tsk_0000000000000004",
        title: "コマンドのヘルプを更新する",
        project_id: "toolbox",
        status: "review",
        updated_at: ago(24),
        last_start: last("claude", { summary: "使用例を6件足しました" }),
      },
      {
        ...task,
        id: "tsk_0000000000000006",
        title: "一覧の並び順を保存できるようにする",
        status: "open",
        updated_at: ago(5),
        last_start: last("codex", { status: "queued", reason: "project_busy" }),
      },
      {
        ...task,
        id: "tsk_0000000000000007",
        title: "古い設定ファイルの読み込みをやめる",
        project_id: "toolbox",
        status: "open",
        updated_at: ago(3000),
      },
      {
        ...task,
        id: "tsk_0000000000000008",
        title: "サムネイルの色がずれる原因を調べる",
        project_id: "orchard",
        status: "interrupted",
        updated_at: ago(65),
        last_start: last("muse", { status: "failed", reason: "no_response" }),
      },
    ],
    finished: [
      done(
        1,
        "起動にかかる時間を半分にする",
        "atlas",
        58,
        "codex",
        "起動時の読み込みを後回しにして、平均 1.8 秒から 0.8 秒になりました。計測の結果は PR に載せています。",
      ),
      done(
        2,
        "書き出しの形式を選べるようにする",
        "orchard",
        190,
        "claude",
        "PNG と WebP を選べるようにしました。既定は今までどおり PNG です。",
      ),
      done(
        3,
        "依存パッケージの更新を確かめる",
        "toolbox",
        1500,
        "muse",
        "更新が必要なものは2件です。",
      ),
    ],
    leases: [
      lease,
      {
        ...lease,
        id: "lse_0000000000000002",
        project_id: "orchard",
        host_id: "build",
        agent_id: "claude",
        task_id: "tsk_0000000000000003",
        activity_text: "変換前後の画質と処理時間を比較中",
        last_activity_at: ago(6),
        latest_worker_status: "needs_input",
        asking: { kind: "input", text: "画質を優先しますか、速さを優先しますか？" },
      },
    ],
    prs: [
      pr(17, "toolbox", "ヘルプに使用例を追加", 24, {
        task_title: "コマンドのヘルプを更新する",
        task_id: "tsk_0000000000000004",
      }),
      pr(41, "atlas", "起動時の読み込みを後回しにする", 58),
      pr(40, "atlas", "検索欄の余白を直す", 200, { ci: "failed" }),
      pr(12, "orchard", "書き出しの形式を選べるようにする", 190, { ci: "pending" }),
      pr(9, "orchard", "画像の読み込みを並列にする", 4000, { draft: true, ci: null }),
    ],
    events: [
      {
        seq: 1,
        type: "worker.status",
        lease_id: lease.id,
        task_id: taskId,
        payload: { state: "working" },
        created_at: ago(2),
      },
    ],
  };
}

// レビューのタスクだけは、報告と成果物と経過を持つ
function detailOf(task) {
  if (task.status !== "review") return { events: [], artifacts: [] };
  const event = (seq, type, payload, minutes) => ({
    seq,
    type,
    payload,
    task_id: task.id,
    lease_id: "lse_0000000000000009",
    created_at: ago(minutes),
  });
  const artifact = (id, kind, ref, state, data) => ({
    id,
    kind,
    ref,
    state,
    data,
    task_id: task.id,
    lease_id: "lse_0000000000000009",
    created_at: ago(24),
    updated_at: ago(24),
  });
  return {
    report: {
      status: "done",
      summary:
        "ヘルプに使用例を6件足し、長い説明を折り返すようにしました。\n幅 80 桁と 120 桁の端末で表示を確かめています。",
      reported_at: ago(24),
    },
    leases: [
      {
        ...dates,
        id: "lse_0000000000000009",
        agent_id: "claude",
        host_id: "lab",
        project_id: task.project_id,
        task_id: task.id,
        status: "released",
        acquired_at: ago(88),
        updated_at: ago(24),
        external_ref: {},
        latest_worker_status: "finished",
        latest_worker_status_at: ago(24),
        activity_text: null,
        last_activity_at: ago(24),
        instruction_closed: true,
      },
    ],
    artifacts: [
      artifact("art_a", "pr", "example/toolbox#17", "open", {
        title: "ヘルプに使用例を追加",
        branch: "docs/help-examples",
      }),
      artifact("art_b", "video", "https://hub.example/v1/media/med_0000000000000000", null, {
        title: "help-80-columns.mp4",
      }),
    ],
    events: [
      event(20, "pr.ci", { ref: "example/toolbox#17", ci: "passed", state: "open" }, 20),
      event(19, "worker.status", { state: "finished", report_status: "done" }, 24),
      ...[30, 36, 41, 47].map((minutes, i) =>
        event(18 - i, "worker.activity", { text: `使用例 ${4 - i} の表示を確認中` }, minutes),
      ),
      event(12, "worker.status", { state: "working" }, 87),
      event(11, "lease.acquired", { agent_id: "claude" }, 88),
    ],
  };
}

const browser = await launch();
try {
  for (const [name, width, height, colorScheme, empty] of [
    ["desktop", 1440, 960, "light", false],
    ["mobile", 390, 844, "light", false],
    ["dark", 1280, 900, "dark", false],
    ["compact", 320, 720, "dark", false],
    ["tablet", 820, 1024, "light", false],
    ["empty", 1280, 850, "light", true],
  ]) {
    const data = snapshot(empty);
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme,
      locale: "ja-JP",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(6000);
    const errors = [];
    const sent = [];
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
      if (path === "/api/snapshot") return route.fulfill({ json: data });
      if (path === "/api/wait") return route.fulfill({ json: { changed: false } });
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        sent.push({ path, body });
        if (path === `/api/tasks/${stoppedId}/reopen`) {
          data.tasks.find((t) => t.id === stoppedId).status = "open";
        } else errors.push(path);
        return route.fulfill({ json: { ok: true } });
      }
      if (path.startsWith("/api/tasks/")) {
        const task = [...data.tasks, ...(data.finished ?? [])].find(
          (t) => t.id === path.split("/").at(-1),
        );
        return route.fulfill({
          json: {
            task,
            leases: data.leases.filter((l) => l.task_id === task.id),
            ...detailOf(task),
            instructions: [],
          },
        });
      }
      if (path.endsWith("/finished-tasks")) {
        const rows = data.finished ?? [];
        return route.fulfill({ json: { tasks: rows, total: rows.length, limit: 20, offset: 0 } });
      }
      if (path === "/api/artifacts")
        return route.fulfill({ json: { items: [], counts: null, next_cursor: null } });
      if (path === "/api/hosts/lab")
        return route.fulfill({
          json: {
            host: data.hosts[0],
            leases: data.leases.filter((l) => l.host_id === "lab"),
            events: [],
          },
        });
      if (path === "/api/connections") return route.fulfill({ json: [] });
      if (path.startsWith("/api/runner"))
        return route.fulfill({ json: { devices: [], runners: [], projects: [], hosts: [] } });
      errors.push(path);
      return route.fulfill({ status: 404, json: {} });
    });
    const capture = async (suffix) => {
      const overflow = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            "html,.overview,.ov-card,.ov-layout,.ov-tools,.page-wrap,.res-pool,.tab-bar,.center-header,.qt-question",
          ),
        )
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      );
      assert.deepEqual(overflow, [], name + suffix + JSON.stringify(overflow));
      await page.screenshot({ animations: "disabled", path: join(out, `${name}${suffix}.png`) });
    };
    await page.goto(`${origin}/`);
    await page.locator('[data-page="home"]').waitFor();
    await capture("");
    const open = async (hash, selector, suffix) => {
      await page.goto(`${origin}/#/${hash}`);
      await page.locator(selector).first().waitFor();
      await capture(suffix);
    };
    await open("tasks", '[data-page="tasks"]', "-tasks");
    await open("reviews", '[data-page="reviews"]', "-reviews");
    await open("resources", '[data-page="resources"]', "-resources");
    if (width < 768) {
      await page.locator(".tab-bar [data-hamburger]").click();
      await page.locator(".sidebar-sheet").waitFor();
      await capture("-menu");
      await page.keyboard.press("Escape");
      await page.locator(".sidebar-sheet").waitFor({ state: "hidden" });
    }
    if (!empty) {
      await page.goto(`${origin}/#/`);
      const rows = (group) => page.locator(`[data-group="${group}"]`);
      assert.equal(await rows("asking").locator(".qt-question").count(), 1);
      // 実行中の下に、開始を待つ作業も並べる
      assert.equal(await rows("running").locator(".ov-item").count(), 2);
      assert.equal(await rows("review").locator("[data-review-row]").count(), 5);
      await open("tasks?finished", ".ov-item", "-finished");
      await open("projects/toolbox", '[data-page="project"]', "-project");
      await open("tasks/tsk_0000000000000004", ".detail-grid", "-report");
      await open("resources/hosts/lab", ".detail-grid", "-host");
      await page.goto(`${origin}/#/`);
      await rows("asking").locator("a").first().click();
      await page.locator(".detail-grid").waitFor();
      await capture("-task");
      data.tasks.push({
        ...data.tasks[0],
        id: stoppedId,
        status: "interrupted",
        title: "中断した処理を再開する",
      });
      await page.goto(`${origin}/#/tasks/${stoppedId}`);
      await page.getByRole("button", { name: "未着手に戻す" }).click();
      await page.locator(".qt-manual").waitFor({ state: "detached" });
      assert.deepEqual(sent, [
        { path: `/api/tasks/${stoppedId}/reopen`, body: { updated_at: dates.updated_at } },
      ]);
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log("OK", name);
  }
} finally {
  await browser.close();
}
