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
const manualId = "tsk_0000000000000002";
const taskId = "tsk_0000000000000001";
const questionId = "agd_0000000000000001";

function snapshot(empty) {
  const base = {
    summary: {
      tasks_by_status: {},
      active_leases: [],
      pools: [],
      prs_needing_attention: [],
      agenda: { open_questions: 0, due: [] },
    },
    projects: [],
    agenda: [],
    decided_agenda: [],
    tasks: [],
    leases: [],
    agents: [],
    hosts: [],
    pools: [],
    providers: [],
    prs: [],
    events: [],
    agenda_open_count: 0,
    memory_review_count: 0,
  };
  if (empty) return base;
  const task = {
    ...dates,
    id: taskId,
    title: "検索結果の絞り込みを実装する",
    project_id: "atlas",
    parent_id: null,
    status: "in_progress",
    notes: "モバイルとデスクトップの両方で検証します。",
    data: {},
  };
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
  };
  return {
    ...base,
    projects: ["Atlas", "Orchard", "Toolbox"].map((name, i) => ({
      ...dates,
      id: name.toLowerCase(),
      name,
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
        id: manualId,
        title: "実機で通知音を確認する",
        project_id: "orchard",
        status: "waiting",
        data: {
          waiting_on: "human",
          human_action: "実機で通知音を確認する",
          why_human: "端末のスピーカーから音が出るか確認してください。",
          summary: "実機確認を待っています。",
        },
      },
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
      },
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
      },
    ],
    agenda: [
      {
        ...dates,
        id: questionId,
        kind: "question_to_human",
        status: "open",
        content: "Atlas：検索対象にアーカイブを含めますか？",
        ref: taskId,
        due_at: null,
        options: ["含める", "含めない"],
        resolved_at: null,
      },
    ],
    prs: [
      {
        ...dates,
        id: "art_sample",
        ref: "example/toolbox#17",
        title: "ヘルプに使用例を追加",
        project_id: "toolbox",
        state: "open",
        draft: false,
        ci: "passed",
        task_title: "コマンドのヘルプを更新する",
        task_id: "tsk_0000000000000004",
        url: "https://github.com/example/toolbox/pull/17",
      },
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
        if (path === `/api/tasks/${manualId}/complete-human`) {
          data.tasks.find((t) => t.id === manualId).status = "done";
        } else if (path === `/api/tasks/${stoppedId}/reopen`) {
          data.tasks.find((t) => t.id === stoppedId).status = "open";
        } else if (path === `/api/agenda/${questionId}/answer`) {
          data.decided_agenda.push({
            ...data.agenda.pop(),
            status: "done",
            updated_at: ago(0),
            resolution: { answer: body.answer },
          });
        } else errors.push(path);
        return route.fulfill({ json: { ok: true } });
      }
      if (path.startsWith("/api/tasks/")) {
        const task = data.tasks.find((t) => t.id === path.split("/").at(-1));
        return route.fulfill({
          json: {
            task,
            leases: data.leases.filter((l) => l.task_id === task.id),
            events: [],
            artifacts: [],
            instructions: [],
          },
        });
      }
      if (path === "/api/connection-keys") return route.fulfill({ json: [] });
      if (path.startsWith("/api/runner"))
        return route.fulfill({ json: { devices: [], runners: [], projects: [], hosts: [] } });
      errors.push(path);
      return route.fulfill({ status: 404, json: {} });
    });
    const capture = async (suffix) => {
      const overflow = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            "html,.overview,.ov-card,.ov-layout,.page-wrap,.panel-sheet,.qt-question",
          ),
        )
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
      );
      assert.deepEqual(overflow, [], name + suffix + JSON.stringify(overflow));
      await page.screenshot({ animations: "disabled", path: join(out, `${name}${suffix}.png`) });
    };
    await page.goto(`${origin}/`);
    await page.locator("[data-overview]").waitFor();
    await capture("");
    if (!empty) {
      await page.locator(".ov-filter").getByText("稼働中", { exact: true }).click();
      assert.equal(await page.locator(".ov-work .ov-task").count(), 2);
      await page.locator(".ov-metrics").getByText("要対応").click();
      await page.locator(".panel-sheet .qt-question").waitFor();
      await capture("-panel");
      await page.keyboard.press("Escape");
      await page.locator(".panel-sheet").waitFor({ state: "hidden" });
      await page.locator(".ov-attention").getByText("含める", { exact: true }).click();
      await page.locator(".ov-attention .qt-question").waitFor({ state: "detached" });
      await page.locator(".ov-attention .ov-task").click();
      await page.locator(".qt-manual button").waitFor();
      await capture("-task");
      await page.locator(".qt-manual button").click();
      await page.locator(".qt-manual").waitFor({ state: "detached" });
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
        {
          path: `/api/agenda/${questionId}/answer`,
          body: { updated_at: dates.updated_at, answer: "含める" },
        },
        { path: `/api/tasks/${manualId}/complete-human`, body: { updated_at: dates.updated_at } },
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
