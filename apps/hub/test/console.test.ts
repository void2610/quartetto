import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_PROJECTS } from "@quartetto/core/pure/console";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { notifySockets, waitOnSocket } from "../src/console-inbox-core.js";
import { ConsoleInbox } from "../src/console-inbox.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { writeRelayAgentStatus } from "../src/relay-status.js";
import { wrapD1Database } from "./d1-limit.js";
import { projectBody } from "./fixtures.js";

const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

async function req(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function applyMigrations(db: D1Database): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  // 本番と同じく、すべてのマイグレーションを番号の順に当てる
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    current += `${line}\n`;
    if (/CREATE TRIGGER/i.test(line)) inTrigger = true;
    if (line.trimEnd().endsWith(";")) {
      if (inTrigger && !/^\s*END;/.test(line)) continue;
      inTrigger = false;
      statements.push(current.trim().replace(/;$/, ""));
      current = "";
    }
  }
  await db.batch(statements.filter((s) => s.length > 0).map((s) => db.prepare(s)));
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-console-test" },
  });
  const db = wrapD1Database(await mf.getD1Database("DB"));
  await applyMigrations(db);
  env = { DB: db, HUB_TOKEN: TOKEN };
});

afterAll(async () => {
  await mf.dispose();
});

describe("プロジェクトの目印と表示名 (FIX-58)", () => {
  afterAll(async () => {
    // ほかのテストの projects の数え方へ漏らさない
    await env.DB.prepare("DELETE FROM projects WHERE id = 'fix58-proj'").run();
  });
  it("emoji と display_name が保存され、snapshot に出て、id と repo は変わらない", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('fix58-proj', 'fix58-proj', 'sample-team/fix58', '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    expect(
      await svc.updateProjectLabel("fix58-proj", { emoji: "🧪", display_name: "粒子培養" }),
    ).toEqual({ ok: true });
    const snap = await svc.snapshot();
    const project = snap.projects.find((p) => p.id === "fix58-proj");
    expect(project?.emoji).toBe("🧪");
    expect(project?.display_name).toBe("粒子培養");
    expect(project?.id).toBe("fix58-proj");
    expect(project?.repo).toBe("sample-team/fix58");
    // 空に戻せる
    expect(await svc.updateProjectLabel("fix58-proj", { emoji: null, display_name: "" })).toEqual({
      ok: true,
    });
    const snap2 = await svc.snapshot();
    const cleared = snap2.projects.find((p) => p.id === "fix58-proj");
    expect(cleared?.emoji).toBeNull();
    expect(cleared?.display_name).toBeNull();
    // 無いプロジェクトは ok: false
    expect(await svc.updateProjectLabel("no-such", { emoji: "🌱", display_name: null })).toEqual({
      ok: false,
    });
  });
  it("絵文字2つと41字の表示名は拒む", async () => {
    const svc = createConsoleService(env.DB);
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: "🧪🌱", display_name: null }),
    ).rejects.toThrow("絵文字1つ");
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: null, display_name: "あ".repeat(41) }),
    ).rejects.toThrow("40字");
    // ZWJ でつながる絵文字は1つとして通る
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: "👨‍💻", display_name: "あ".repeat(40) }),
    ).resolves.toEqual({ ok: true });
  });
});

describe("Console RPC の読み書き (CN-05, CN-06)", () => {
  it("snapshot だけで稼働状況とタスクが分かる", async () => {
    const svc = createConsoleService(env.DB);
    const task = await post("/v1/tasks", {
      project_id: null,
      title: "Console確認用",
    });
    expect(task.status).toBe(201);
    const snap = await svc.snapshot();
    expect(snap.tasks.some((t) => t.title === "Console確認用")).toBe(true);
    expect(snap.summary.tasks_by_status.open).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(snap.events)).toBe(true);
    expect(Array.isArray(snap.leases)).toBe(true);
    expect(Array.isArray(snap.prs)).toBe(true);
  });
  it("searchTasks は題名の部分一致で探し、空の語では何も返さない (検索のパレット)", async () => {
    const svc = createConsoleService(env.DB);
    await post("/v1/tasks", {
      project_id: null,
      title: "検索で見つける作業",
    });
    const found = await svc.searchTasks("見つける");
    expect(found.some((t) => t.title === "検索で見つける作業")).toBe(true);
    expect(await svc.searchTasks("存在しない語")).toEqual([]);
    expect(await svc.searchTasks("  ")).toEqual([]);
  });
});

class FakeSocket {
  private readonly listeners = new Map<string, (() => void)[]>();
  readonly sent: string[] = [];
  closed = false;
  accept(): void {}
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(message: string): void {
    if (this.closed) throw new Error("closed");
    this.sent.push(message);
    for (const l of this.listeners.get("message") ?? []) l();
  }
  close(): void {
    this.closed = true;
  }
}

describe("リソース更新の通知", () => {
  it("ConsoleInbox は acceptWebSocket で受け、ping/pong の自動応答を設定する", async () => {
    const accepted: unknown[] = [];
    const view = new FakeSocket();
    const acceptedTags: string[][] = [];
    const autoResponses: { request: string; response: string }[] = [];
    const server = new FakeSocket();
    const client = new FakeSocket();
    const globals = globalThis as Record<string, unknown>;
    const originalPair = globals.WebSocketPair;
    const originalRequestResponsePair = globals.WebSocketRequestResponsePair;
    const originalResponse = globals.Response;
    class FakePair {
      0 = client;
      1 = server;
    }
    class FakeRequestResponsePair {
      constructor(
        readonly request: string,
        readonly response: string,
      ) {}
    }
    class FakeResponse {
      readonly status: number;
      readonly webSocket: unknown;
      constructor(_body: unknown, init?: { status?: number; webSocket?: unknown }) {
        this.status = init?.status ?? 200;
        this.webSocket = init?.webSocket;
      }
      static json(body: unknown, init?: { status?: number }): FakeResponse {
        void body;
        return new FakeResponse(null, init);
      }
    }
    globals.WebSocketPair = FakePair;
    globals.WebSocketRequestResponsePair = FakeRequestResponsePair;
    globals.Response = FakeResponse;
    try {
      const inbox = new ConsoleInbox(
        {
          acceptWebSocket: (ws: WebSocket, tags: string[] = []) => {
            accepted.push(ws);
            acceptedTags.push(tags);
          },
          getWebSockets: () => [server, view] as unknown as WebSocket[],
          setWebSocketAutoResponse: (pair: WebSocketRequestResponsePair) => {
            autoResponses.push(pair);
          },
        },
        env,
      );
      expect(autoResponses).toEqual([{ request: "ping", response: "pong" }]);
      const res = (await inbox.fetch(
        new Request("https://console-inbox/socket", { headers: { Upgrade: "websocket" } }),
      )) as unknown as FakeResponse;
      expect(res.status).toBe(101);
      expect(res.webSocket).toBe(client);
      expect(accepted).toEqual([server]);
      expect(acceptedTags).toEqual([[]]);
      // notify は保った接続へ届き、DO 側から閉じない
      await inbox.fetch(new Request("https://console-inbox/notify", { method: "POST" }));
      expect(server.sent).toEqual(["notify"]);
      expect(view.sent).toEqual(["notify"]);
      expect(server.closed).toBe(false);
    } finally {
      globals.WebSocketPair = originalPair;
      globals.WebSocketRequestResponsePair = originalRequestResponsePair;
      globals.Response = originalResponse;
    }
  });
});

describe("FIX-42: projects / agents / pools / task(id) / agent(id) (CN-23)", () => {
  const put = (path: string, body: unknown) =>
    req(path, { method: "PUT", body: JSON.stringify(body) });
  it("projects は active だけ、agents はつながりつき、pools は使用数つきで返る", async () => {
    expect(
      (await put("/v1/projects/demo42", projectBody("Demo42", "sample-team/demo42"))).status,
    ).toBe(200);
    expect(
      (
        await put(
          "/v1/projects/archived42",
          projectBody("Archived42", null, { status: "archived" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/pools/pool42", {
          capacity: 2,
          paused_until: null,
          description: "テスト用",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/agents/m42", {
          kind: "claude",
          name: "Mac42",
          pool_id: "pool42",
          needs: ["tool:claude"],
          abilities: ["coding"],
          max_concurrency: 3,
          config: {},
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    for (const [id, name, ssh] of [
      ["m42", "Mac42", "m42"],
      ["cloud42", "Cloud42", null],
      ["w42", "W42", "ssh://u@w42:2222"],
    ] as const) {
      expect(
        (
          await put(`/v1/hosts/${id}`, {
            name,
            start: ssh ? "relay" : "container",
            max_concurrency: null,
            one_lease_per_project: true,
            access_policy: null,
            config: ssh
              ? { ssh_host: ssh, platform: "darwin", repo_root: "~/src" }
              : { environment_id: "env_x" },
            enabled: true,
            sort_order: 10,
          })
        ).status,
      ).toBe(200);
    }

    // つながりは D1 の relay_agent_status から読む (RelayHub は呼ばない)
    await writeRelayAgentStatus(env.DB, "m42", true);
    await writeRelayAgentStatus(env.DB, "w42", true);
    const svc = createConsoleService(env.DB);
    const projects = await svc.projects();
    expect(projects.map((p) => p.id)).toContain("demo42");
    expect(projects.map((p) => p.id)).not.toContain("archived42");
    const hosts = await svc.hosts();
    const m42 = hosts.find((e) => e.id === "m42");
    expect(m42?.config.ssh_host).toBe("m42");
    expect(m42?.connected).toBe(true);
    expect((await svc.agents()).find((e) => e.id === "m42")?.max_concurrency).toBe(3);
    expect(m42?.enabled).toBe(true);
    expect(hosts.find((e) => e.id === "cloud42")?.connected).toBeNull();
    expect(hosts.find((e) => e.id === "w42")?.connected).toBe(true);
    await writeRelayAgentStatus(env.DB, "m42", false);
    expect((await svc.hosts()).find((e) => e.id === "m42")?.connected).toBe(false);
    const pools = await svc.pools();
    expect(pools.find((p) => p.id === "pool42")).toMatchObject({ capacity: 2, active: 0 });
    const snap = await svc.snapshot();
    expect(snap.projects.map((p) => p.id)).toContain("demo42");
    expect(snap.hosts?.map((e) => e.id)).toContain("m42");
    expect(snap.pools.map((p) => p.id)).toContain("pool42");
  });
  it("task(id) は notes・lease とエージェント・最新の worker.status・artifact・直近のイベントを出す", async () => {
    const created = await post("/v1/tasks", {
      project_id: "demo42",
      title: "詳細確認用",
      notes: "1行目\n2行目",
    });
    expect(created.status).toBe(201);
    const taskId = (created.body as { id: string }).id;
    const ts = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES (?, ?, ?, ?, 'active', '{}', ?, ?)",
    )
      .bind("lse_4242424242424242", "m42", "demo42", taskId, ts, ts)
      .run();
    await env.DB.prepare("UPDATE leases SET activity_text = ?, last_activity_at = ? WHERE id = ?")
      .bind("画面を撮っています", ts, "lse_4242424242424242")
      .run();
    await env.DB.prepare(
      "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, 'worker.status', ?, ?)",
    )
      .bind(taskId, "lse_4242424242424242", JSON.stringify({ state: "working" }), ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, 'pr', 'sample-team/demo42#7', 'approved', '{}', ?, ?)",
    )
      .bind("art_4242424242424242", taskId, "lse_4242424242424242", ts, ts)
      .run();
    const svc = createConsoleService(env.DB);
    const detail = await svc.task(taskId);
    expect(detail.task.notes).toBe("1行目\n2行目");
    expect(detail.leases).toHaveLength(1);
    expect(detail.leases[0]?.agent_id).toBe("m42");
    expect(detail.leases[0]?.latest_worker_status).toBe("working");
    expect(detail.leases[0]?.latest_worker_status_at).toBe(ts);
    // 返事を待って手を止めた報告は、Console の作業カードに完了ではなく返事待ちとして出す
    await env.DB.prepare(
      "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, 'worker.status', ?, ?)",
    )
      .bind(
        taskId,
        "lse_4242424242424242",
        JSON.stringify({ state: "finished", report_status: "needs_input" }),
        ts,
      )
      .run();
    const waiting = await svc.task(taskId);
    expect(waiting.leases[0]?.latest_worker_status).toBe("needs_input");
    expect(detail.leases[0]?.activity_text).toBe("画面を撮っています");
    expect(detail.leases[0]?.last_activity_at).toBe(ts);
    // snapshot (稼働中の一覧・エージェント) にも同じ activity が出る
    const snap = await svc.snapshot();
    const snapLease = snap.leases.find((l) => l.id === "lse_4242424242424242");
    expect(snapLease?.activity_text).toBe("画面を撮っています");
    expect(snapLease?.last_activity_at).toBe(ts);
    expect(detail.artifacts.map((a) => a.ref)).toContain("sample-team/demo42#7");
    expect(detail.events.map((e) => e.type)).toContain("worker.status");
    await expect(svc.task("tsk_0000000000000000")).rejects.toBeTruthy();

    // 別のタスクの lease の続きで作った PR は、成果物の lease_id でそのタスクの担当にも出る
    const other = await post("/v1/tasks", { project_id: "demo42", title: "続きで作った側" });
    const otherId = (other.body as { id: string }).id;
    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, 'pr', 'sample-team/demo42#8', 'open', '{}', ?, ?)",
    )
      .bind("art_4343434343434343", otherId, "lse_4242424242424242", ts, ts)
      .run();
    const otherDetail = await svc.task(otherId);
    expect(otherDetail.leases.map((l) => l.id)).toEqual(["lse_4242424242424242"]);

    const exDetail = await svc.agent("m42");
    expect(exDetail.agent.id).toBe("m42");
    expect(exDetail.leases.map((l) => l.id)).toContain("lse_4242424242424242");
    expect(exDetail.events.map((e) => e.type)).toContain("worker.status");
    await expect(svc.agent("no-such")).rejects.toBeTruthy();
  });
});

describe("作業パネルのレビュー待ちに渡す PR", () => {
  it("開いている PR をすべて、題・URL・下書き・CI 付きで渡し、マージ済み・閉じたものは渡さない", async () => {
    const ts = new Date().toISOString();
    const insert = (id: string, ref: string, state: string, data: Record<string, unknown>) =>
      env.DB.prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'pr', ?, ?, ?, ?, ?)",
      )
        .bind(id, ref, state, JSON.stringify(data), ts, ts)
        .run();
    await insert("art_7070707070707001", "sample-team/review#1", "open", {
      title: "下書きの PR",
      url: "https://github.com/sample-team/review/pull/1",
      body: "本文は渡さない",
      draft: true,
      ci: "pending",
    });
    await insert("art_7070707070707002", "sample-team/review#2", "merged", { title: "済んだ PR" });
    await insert("art_7070707070707003", "sample-team/review#3", "closed", { title: "閉じた PR" });
    const prs = await createConsoleService(env.DB).prs();
    const open = prs.find((p) => p.ref === "sample-team/review#1");
    expect(open).toMatchObject({
      title: "下書きの PR",
      url: "https://github.com/sample-team/review/pull/1",
      draft: true,
      ci: "pending",
    });
    expect(open && "body" in open).toBe(false);
    expect(
      prs.some((p) => p.ref === "sample-team/review#2" || p.ref === "sample-team/review#3"),
    ).toBe(false);
  });
});

describe("Console の更新待ち", () => {
  it("waitForChange は25秒で切り、変化があれば true を返す", async () => {
    const noInbox = createConsoleService(env.DB);
    await expect(noInbox.waitForChange(25_000)).resolves.toBe(false);
    let seen = 0;
    const withInbox = createConsoleService(env.DB, {
      waitInbox: async (ms) => {
        seen = ms;
        return true;
      },
    });
    await expect(withInbox.waitForChange(60_000)).resolves.toBe(true);
    expect(seen).toBe(25_000);
    const timeout = createConsoleService(env.DB, { waitInbox: async () => false });
    await expect(timeout.waitForChange(25_000)).resolves.toBe(false);
  });
  it("ConsoleInbox の待ちは notify で解け、解けた接続は閉じる", async () => {
    const ws = new FakeSocket();
    const waiting = waitOnSocket(ws, 5_000);
    expect(notifySockets([ws])).toBe(1);
    await expect(waiting).resolves.toBe(true);
    expect(ws.closed).toBe(true);
    expect(notifySockets([ws])).toBe(0);
    const idle = new FakeSocket();
    await expect(waitOnSocket(idle, 30)).resolves.toBe(false);
    expect(idle.closed).toBe(true);
  });
});

describe("snapshot のタスク (FIX-61)", () => {
  it("active な lease のタスクは完了していても snapshot に入り、lease の無い完了タスクは入らない", async () => {
    const ts = "2026-11-29T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('p61', 'P61', NULL, '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('e61', 'muse', 'E61', NULL, '[]', '[]', NULL, '{}', 1, 10, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_61leased', 'p61', NULL, '完了したが lease 中の作業', 'done', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_61plain', 'p61', NULL, '完了しただけの作業', 'done', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES ('lse_61', 'e61', 'p61', 'tsk_61leased', 'active', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    const svc = createConsoleService(env.DB);
    const snap = await svc.snapshot();
    const ids = snap.tasks.map((t) => t.id);
    expect(ids).toContain("tsk_61leased");
    expect(ids).not.toContain("tsk_61plain");
    expect(snap.tasks.find((t) => t.id === "tsk_61leased")?.title).toBe(
      "完了したが lease 中の作業",
    );
  });
});

describe("終わったタスク (finishedTasks)", () => {
  it("そのプロジェクトの done / cancelled だけを updated_at の新しい順に返し、snapshot には入らない", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('other-proj', 'other-proj', NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    const seed = async (
      id: string,
      projectId: string | null,
      status: string,
      updatedAt: string,
    ) => {
      await env.DB.prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, '', '{}', ?, ?)",
      )
        .bind(id, projectId, `終わった確認 ${id}`, status, updatedAt, updatedAt)
        .run();
    };
    await seed("tsk_fin_old", "demo42", "done", "2026-01-01T00:00:00.000Z");
    await seed("tsk_fin_new", "demo42", "cancelled", "2026-01-03T00:00:00.000Z");
    await seed("tsk_fin_mid", "demo42", "done", "2026-01-02T00:00:00.000Z");
    await seed("tsk_fin_open", "demo42", "in_progress", "2026-01-04T00:00:00.000Z");
    await seed("tsk_fin_other", "other-proj", "done", "2026-01-05T00:00:00.000Z");
    await seed("tsk_fin_none", null, "done", "2026-01-06T00:00:00.000Z");

    const page = await svc.finishedTasks("demo42");
    expect(page.total).toBe(3);
    expect(page.limit).toBe(20);
    expect(page.offset).toBe(0);
    expect(page.tasks.map((t) => t.id)).toEqual(["tsk_fin_new", "tsk_fin_mid", "tsk_fin_old"]);
    expect(page.tasks.map((t) => t.status)).toEqual(["cancelled", "done", "done"]);

    // snapshot には終わったタスクは入らない (進行中のものは入る)
    const snap = await svc.snapshot();
    expect(snap.tasks.map((t) => t.id)).not.toContain("tsk_fin_new");
    expect(snap.tasks.map((t) => t.id)).toContain("tsk_fin_open");

    // プロジェクト無しは project_id が NULL のものだけ
    const nonePage = await svc.finishedTasks(null);
    expect(nonePage.tasks.map((t) => t.id)).toContain("tsk_fin_none");
    expect(nonePage.tasks.map((t) => t.id)).not.toContain("tsk_fin_old");

    // ALL_PROJECTS はプロジェクトをまたいで新しい順に返す
    const all = await svc.finishedTasks(ALL_PROJECTS);
    const ids = all.tasks.map((t) => t.id).filter((id) => id.startsWith("tsk_fin_"));
    expect(ids).toEqual([
      "tsk_fin_none",
      "tsk_fin_other",
      "tsk_fin_new",
      "tsk_fin_mid",
      "tsk_fin_old",
    ]);
  });

  it("完了したタスクに Worker の報告の要約を付け、依頼文は一覧へ入れない", async () => {
    const svc = createConsoleService(env.DB);
    const at = "2027-01-01T00:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_reported', 'demo42', NULL, '報告の確認', 'done', 'メモ', '{\"goal\":\"長い依頼文\"}', ?, ?)",
      ).bind(at, at),
      env.DB.prepare(
        "INSERT INTO worker_starts (request_id, task_id, input, status, result, created_at, updated_at) VALUES ('reported-1', 'tsk_reported', '{\"kind\":\"claude\"}', 'finished', ?, ?, ?)",
      ).bind(JSON.stringify({ status: "done", summary: "直しました" }), at, at),
    ]);
    const [recent] = (await svc.snapshot()).finished ?? [];
    expect(recent).toMatchObject({
      id: "tsk_reported",
      notes: "",
      data: {},
      last_start: { kind: "claude", report_status: "done", summary: "直しました" },
    });
    const detail = await svc.task("tsk_reported");
    expect(detail.task.data).toEqual({ goal: "長い依頼文" });
    expect(detail.report).toEqual({ status: "done", summary: "直しました", reported_at: at });
  });

  it("20件ずつ読み足せる (limit / offset と総数)", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('fin-page', 'fin-page', NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    for (let i = 0; i < 25; i++) {
      const suffix = String(i).padStart(2, "0");
      await env.DB.prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, 'fin-page', NULL, ?, 'done', '', '{}', ?, ?)",
      )
        .bind(
          `tsk_finpage_${suffix}`,
          `ページ確認 ${suffix}`,
          `2026-02-01T00:${suffix}:00.000Z`,
          `2026-02-01T00:${suffix}:00.000Z`,
        )
        .run();
    }
    const first = await svc.finishedTasks("fin-page", 20, 0);
    expect(first.total).toBe(25);
    expect(first.tasks).toHaveLength(20);
    expect(first.tasks[0]?.id).toBe("tsk_finpage_24");
    const rest = await svc.finishedTasks("fin-page", 20, 20);
    expect(rest.tasks).toHaveLength(5);
    expect(rest.tasks[0]?.id).toBe("tsk_finpage_04");
    const ids = [...first.tasks, ...rest.tasks].map((t) => t.id);
    expect(new Set(ids).size).toBe(25);
    // 既定の大きさは20件
    const defaulted = await svc.finishedTasks("fin-page");
    expect(defaulted.limit).toBe(20);
    expect(defaulted.tasks).toHaveLength(20);
    // limit = 0 は件数だけ (見出しの先読み用): 行は返さず total だけが返る
    const countOnly = await svc.finishedTasks("fin-page", 0, 0);
    expect(countOnly.total).toBe(25);
    expect(countOnly.tasks).toEqual([]);
    expect(countOnly.limit).toBe(0);
  });
});

describe("タスクを消す (cancelTask)", () => {
  it("cancelTask でタスクが cancelled になり task.cancelled の出来事が残る", async () => {
    const svc = createConsoleService(env.DB);
    const ts = "2026-01-07T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_cancel_me', 'demo42', NULL, '消す確認', 'open', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    expect(await svc.cancelTask("tsk_cancel_me")).toEqual({ ok: true });
    const row = await env.DB.prepare("SELECT status FROM tasks WHERE id = 'tsk_cancel_me'").first<{
      status: string;
    }>();
    expect(row?.status).toBe("cancelled");
    const events = await env.DB.prepare(
      "SELECT type FROM events WHERE task_id = 'tsk_cancel_me' AND type = 'task.cancelled'",
    ).all();
    expect(events.results).toHaveLength(1);
    // 終わったタスクとして引ける
    const page = await svc.finishedTasks("demo42");
    expect(page.tasks.map((t) => t.id)).toContain("tsk_cancel_me");
    // 2回目も出来事は増えない
    expect(await svc.cancelTask("tsk_cancel_me")).toEqual({ ok: true });
    const again = await env.DB.prepare(
      "SELECT type FROM events WHERE task_id = 'tsk_cancel_me' AND type = 'task.cancelled'",
    ).all();
    expect(again.results).toHaveLength(1);
    // 無いタスクは 404
    await expect(svc.cancelTask("tsk_no_such_task")).rejects.toThrow();
  });
});

describe("プロジェクトの並び替え (FIX-66)", () => {
  const ids = ["fix66-a", "fix66-b", "fix66-c"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM projects WHERE id LIKE 'fix66-%'").run();
  });
  it("reorderProjects で sort_order が振り直され、一覧がその順で返る", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    // 既定は id の順
    const before = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(before.map((p) => p.id)).toEqual(["fix66-a", "fix66-b", "fix66-c"]);
    expect(await svc.reorderProjects(["fix66-c", "fix66-a", "fix66-b"])).toEqual({ ok: true });
    const after = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(after.map((p) => p.id)).toEqual(["fix66-c", "fix66-a", "fix66-b"]);
    expect(after.map((p) => p.sort_order)).toEqual([10, 20, 30]);
    // snapshot でも同じ順に出る
    const snap = await svc.snapshot();
    expect(snap.projects.filter((p) => ids.includes(p.id)).map((p) => p.id)).toEqual([
      "fix66-c",
      "fix66-a",
      "fix66-b",
    ]);
    // 不正な指定は拒む
    await expect(svc.reorderProjects([])).rejects.toThrow("並びの指定が不正");
  });
});

describe("プロジェクトを左の一覧から隠す", () => {
  const ids = ["hide-a", "hide-b"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM projects WHERE id LIKE 'hide-%'").run();
  });
  it("setProjectHidden で hidden_at が付き外れし、並び順は変わらない", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    await svc.reorderProjects(["hide-b", "hide-a"]);
    const before = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(before.map((p) => p.hidden_at)).toEqual([null, null]);
    expect(await svc.setProjectHidden("hide-b", true)).toEqual({ ok: true });
    const hidden = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(hidden.map((p) => p.id)).toEqual(["hide-b", "hide-a"]);
    expect(typeof hidden[0]?.hidden_at).toBe("string");
    expect(hidden.map((p) => p.sort_order)).toEqual(before.map((p) => p.sort_order));
    // snapshot にも hidden_at が載る (隠しても一覧から外さない)
    const snap = await svc.snapshot();
    expect(snap.projects.find((p) => p.id === "hide-b")?.hidden_at).toBe(hidden[0]?.hidden_at);
    expect(await svc.setProjectHidden("hide-b", false)).toEqual({ ok: true });
    const shown = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(shown.map((p) => p.hidden_at)).toEqual([null, null]);
    // 無いプロジェクトは ok: false
    expect(await svc.setProjectHidden("hide-none", true)).toEqual({ ok: false });
  });
});

describe("エージェントの設定の変更", () => {
  const ids = ["exset-a", "exset-b", "exset-c"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM agents WHERE id LIKE 'exset-%'").run();
  });
  it("優先の順を保存でき、一覧がその順で返る", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES (?, 'claude', ?, '[]', '[]', '{}', 1, 100, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    // 優先の順が無い行は末尾に寄り、その中は id の順
    const before = (await svc.agents()).filter((e) => ids.includes(e.id));
    expect(before.map((e) => e.id)).toEqual(["exset-a", "exset-b", "exset-c"]);
    // すべてのエージェントを1回ずつ並べる。exset の3件を先頭に置き、ほかはいまの順のまま後ろへ
    const others = (await svc.agents()).map((e) => e.id).filter((id) => !ids.includes(id));
    expect(await svc.reorderAgents(["exset-c", "exset-a", "exset-b", ...others])).toEqual({
      ok: true,
    });
    const after = (await svc.agents()).filter((e) => ids.includes(e.id));
    expect(after.map((e) => e.id)).toEqual(["exset-c", "exset-a", "exset-b"]);
    expect(after.map((e) => e.sort_order)).toEqual([10, 20, 30]);
    await expect(svc.reorderAgents([])).rejects.toThrow("並びの指定が不正");
    // 抜け・知らない id・重なりは、前の順を残さずに断る
    await expect(svc.reorderAgents(["exset-c", "exset-a", ...others])).rejects.toThrow(
      "一覧に含まれていない ID（exset-b）",
    );
    await expect(
      svc.reorderAgents(["exset-c", "exset-a", "exset-b", "exset-x", ...others]),
    ).rejects.toThrow("未登録の ID（exset-x）");
    await expect(
      svc.reorderAgents(["exset-c", "exset-a", "exset-b", "exset-b", ...others]),
    ).rejects.toThrow("同じ ID が複数回");
  });
  it("使う／使わないと同時に動かせる数を変えられ、指定の無い・不正な値は断る", async () => {
    const svc = createConsoleService(env.DB);
    expect(
      await svc.updateAgentSettings("exset-a", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: true });
    let a = (await svc.agents()).find((e) => e.id === "exset-a");
    expect(a?.enabled).toBe(false);
    expect(a?.max_concurrency).toBeNull();
    expect(await svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 3 })).toEqual(
      {
        ok: true,
      },
    );
    a = (await svc.agents()).find((e) => e.id === "exset-a");
    expect(a?.enabled).toBe(true);
    expect(a?.max_concurrency).toBe(3);
    expect(
      await svc.updateAgentSettings("exset-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    // どちらの項目も補わない。欠けた項目の名前を付けて断る
    await expect(svc.updateAgentSettings("exset-a", {})).rejects.toThrow(
      "指定がありません: enabled, max_concurrency",
    );
    await expect(svc.updateAgentSettings("exset-a", { enabled: false })).rejects.toThrow(
      "指定がありません: max_concurrency",
    );
    await expect(svc.updateAgentSettings("exset-a", { max_concurrency: 2 })).rejects.toThrow(
      "指定がありません: enabled",
    );
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: "yes", max_concurrency: null }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 0 }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 1.5 }),
    ).rejects.toThrow("不正");
  });
});

describe("リソース画面のエージェントと台 (snapshot)", () => {
  const TS = "2026-12-10T00:00:00.000Z";
  const hostIds = ["mac-a", "mac-b", "win-a", "cloud"];
  const agentIds = ["res-claude", "res-claude-api", "res-muse"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM events WHERE lease_id LIKE 'lse_res%'").run();
    await env.DB.prepare("DELETE FROM leases WHERE id LIKE 'lse_res%'").run();
    await env.DB.prepare("DELETE FROM tasks WHERE id = 'res-task'").run();
    await env.DB.prepare("DELETE FROM hosts WHERE id LIKE 'res-%'").run();
    await env.DB.prepare("DELETE FROM agents WHERE id LIKE 'res-%'").run();
    await env.DB.prepare(
      "DELETE FROM hosts WHERE id IN ('mac-a', 'mac-b', 'win-a', 'cloud')",
    ).run();
    await env.DB.prepare("DELETE FROM projects WHERE id = 'res-proj'").run();
  });
  it("snapshot にエージェントと台・組める台・台ごとの active・接続・lease の agent_id/host_id が出る", async () => {
    const db = env.DB;
    await db
      .prepare(
        "INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('res-proj', 'UE5', 'o/ue5', '{}', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    const host = (
      id: string,
      name: string,
      start: string,
      labels: string[],
      max: number | null,
      config: Record<string, unknown>,
      sort: number,
    ) =>
      db
        .prepare(
          "INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, config, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?)",
        )
        .bind(id, name, start, JSON.stringify(labels), max, JSON.stringify(config), sort, TS, TS)
        .run();
    await host(
      "mac-a",
      "mac-a",
      "relay",
      ["os:macos", "tool:claude", "tool:unity", "reach:ssh"],
      4,
      { ssh_host: "mac-a" },
      10,
    );
    await host(
      "mac-b",
      "mac-b",
      "relay",
      ["os:macos", "tool:claude", "tool:unity", "tool:xcode", "tool:unreal", "reach:ssh"],
      2,
      { ssh_host: "mac-b" },
      20,
    );
    await host(
      "win-a",
      "win-a",
      "relay",
      ["os:windows", "os:linux", "tool:claude", "tool:unity", "tool:unreal", "reach:ssh"],
      3,
      { ssh_host: "win-a" },
      30,
    );
    await host(
      "cloud",
      "クラウド",
      "container",
      ["os:linux", "tool:claude"],
      null,
      { environment_id: "env_x" },
      40,
    );
    const agent = (
      id: string,
      kind: string,
      name: string,
      needs: string[],
      max: number | null,
      config: Record<string, unknown>,
      sort: number,
    ) =>
      db
        .prepare(
          "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, '[]', ?, ?, 1, ?, ?, ?)",
        )
        .bind(id, kind, name, JSON.stringify(needs), max, JSON.stringify(config), sort, TS, TS)
        .run();
    await agent("res-claude", "claude", "Claude", ["tool:claude"], null, {}, 20);
    await agent(
      "res-claude-api",
      "claude-api",
      "Claude API",
      ["tool:claude", "reach:ssh"],
      1,
      {},
      30,
    );
    await agent("res-muse", "muse", "Muse", ["reach:ssh"], null, { control_host: "mac-a" }, 40);
    const lease = (id: string, agentId: string, hostId: string) =>
      db
        .prepare(
          "INSERT INTO leases (id, project_id, task_id, status, external_ref, agent_id, host_id, acquired_at, updated_at) VALUES (?, 'res-proj', NULL, 'active', '{}', ?, ?, ?, ?)",
        )
        .bind(id, agentId, hostId, TS, TS)
        .run();
    await lease("lse_res1", "res-muse", "mac-b");
    await lease("lse_res2", "res-muse", "win-a");

    // win-a だけ切れていることにする (つながりは D1 の relay_agent_status)
    await writeRelayAgentStatus(db, "mac-a", true);
    await writeRelayAgentStatus(db, "mac-b", true);
    await writeRelayAgentStatus(db, "win-a", false);
    const svc = createConsoleService(db);
    const snap = await svc.snapshot();
    const agents = (snap.agents ?? []).filter((a) => agentIds.includes(a.id));
    const hosts = (snap.hosts ?? []).filter((h) => hostIds.includes(h.id));
    expect(agents.map((a) => a.id)).toEqual(agentIds);
    expect(hosts.map((h) => h.id)).toEqual(hostIds);
    const byAgent = new Map(agents.map((a) => [a.id, a] as const));
    expect(byAgent.get("res-claude")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a", "cloud"]);
    expect(byAgent.get("res-claude-api")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(byAgent.get("res-muse")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(byAgent.get("res-muse")?.active).toBe(2);
    const byHost = new Map(hosts.map((h) => [h.id, h] as const));
    expect(byHost.get("mac-a")?.active).toBe(0);
    expect(byHost.get("mac-b")?.active).toBe(1);
    expect(byHost.get("win-a")?.active).toBe(1);
    expect(byHost.get("cloud")?.active).toBe(0);
    expect(byHost.get("mac-a")?.connected).toBe(true);
    expect(byHost.get("win-a")?.connected).toBe(false);
    expect(byHost.get("cloud")?.connected).toBeNull();
    const leases = snap.leases
      .filter((l) => l.id.startsWith("lse_res"))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(leases.map((l) => [l.agent_id, l.host_id])).toEqual([
      ["res-muse", "mac-b"],
      ["res-muse", "win-a"],
    ]);
    expect(snap.agents?.find((e) => e.id === "res-muse")?.fit_host_ids).toContain("mac-b");
  });
  it("エージェントと台の使う／使わない・同時に動かせる数を変えられ、指定の無い・不正な値は断る", async () => {
    const svc = createConsoleService(env.DB);
    expect(
      await svc.updateAgentSettings("res-claude-api", { enabled: false, max_concurrency: 2 }),
    ).toEqual({ ok: true });
    let agent = (await svc.agents()).find((a) => a.id === "res-claude-api");
    expect(agent?.enabled).toBe(false);
    expect(agent?.max_concurrency).toBe(2);
    expect(
      await svc.updateHostSettings("mac-b", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: true });
    let host = (await svc.hosts()).find((h) => h.id === "mac-b");
    expect(host?.enabled).toBe(false);
    expect(host?.max_concurrency).toBeNull();
    // 元に戻す
    await svc.updateAgentSettings("res-claude-api", { enabled: true, max_concurrency: 1 });
    await svc.updateHostSettings("mac-b", { enabled: true, max_concurrency: 2 });
    agent = (await svc.agents()).find((a) => a.id === "res-claude-api");
    host = (await svc.hosts()).find((h) => h.id === "mac-b");
    expect(agent?.enabled).toBe(true);
    expect(host?.enabled).toBe(true);
    expect(
      await svc.updateAgentSettings("res-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    expect(
      await svc.updateHostSettings("res-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    await expect(svc.updateAgentSettings("res-claude", {})).rejects.toThrow(
      "指定がありません: enabled, max_concurrency",
    );
    await expect(svc.updateHostSettings("mac-a", { enabled: true })).rejects.toThrow(
      "指定がありません: max_concurrency",
    );
    await expect(
      svc.updateAgentSettings("res-claude", { enabled: "yes", max_concurrency: null }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateHostSettings("mac-a", { enabled: true, max_concurrency: 0 }),
    ).rejects.toThrow("不正");
  });
  it("エージェントと台の優先の順を保存すると隣と sort_order が入れ替わり、一覧の並びが変わる", async () => {
    const svc = createConsoleService(env.DB);
    const swapNeighbor = async (
      list: () => Promise<{ id: string; sort_order: number }[]>,
      reorder: (ids: string[]) => Promise<{ ok: boolean }>,
      id: string,
    ) => {
      // いまの並びで振り直してから、隣と入れ替える
      const before = await list();
      expect(await reorder(before.map((x) => x.id))).toEqual({ ok: true });
      const normalized = await list();
      const i = normalized.findIndex((x) => x.id === id);
      const neighbor = normalized[i + 1] as { id: string; sort_order: number };
      const ids = normalized.map((x) => x.id);
      ids[i] = neighbor.id;
      ids[i + 1] = id;
      expect(await reorder(ids)).toEqual({ ok: true });
      const after = await list();
      expect(after.map((x) => x.id)).toEqual(ids);
      expect(after.find((x) => x.id === id)?.sort_order).toBe(neighbor.sort_order);
      expect(after.find((x) => x.id === neighbor.id)?.sort_order).toBe(normalized[i]?.sort_order);
      // 元の並びに戻す (あとのテストの fit_host_ids の順を変えない)
      expect(await reorder(normalized.map((x) => x.id))).toEqual({ ok: true });
    };
    await swapNeighbor(
      () => svc.agents(),
      (ids) => svc.reorderAgents(ids),
      "res-claude",
    );
    await swapNeighbor(
      () => svc.hosts(),
      (ids) => svc.reorderHosts(ids),
      "mac-a",
    );
    await expect(svc.reorderAgents([])).rejects.toThrow("並びの指定が不正");
    await expect(svc.reorderHosts(["mac-a"])).rejects.toThrow(
      "ホストの並び順を保存できません。一覧に含まれていない ID",
    );
  });
  it("agent(id)・host(id) は本体・active な lease・経過 (新しい順、上限50件) を返し、索引で引く", async () => {
    const db = env.DB;
    await db
      .prepare(
        "INSERT INTO tasks (id, project_id, title, status, notes, data, created_at, updated_at) VALUES ('res-task', 'res-proj', '終わった作業', 'done', '', '{}', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    // 閉じた lease の経過も詳細に出る (cloud で終わった Claude API の作業)
    await db
      .prepare(
        "INSERT INTO leases (id, project_id, task_id, status, external_ref, agent_id, host_id, acquired_at, updated_at) VALUES ('lse_res9', 'res-proj', 'res-task', 'released', '{}', 'res-claude-api', 'cloud', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    const event = (leaseId: string, taskId: string | null, type: string, payload: object) =>
      db
        .prepare(
          "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(taskId, leaseId, type, JSON.stringify(payload), TS)
        .run();
    await event("lse_res9", "res-task", "lease.acquired", {});
    await event("lse_res9", "res-task", "worker.status", { state: "finished" });
    await event("lse_res9", "res-task", "lease.released", { reason: "closed" });
    // 上限50件の確かめに、Muse の lease へ出来事を55件入れる
    await db.batch(
      Array.from({ length: 55 }, () =>
        db
          .prepare(
            "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (NULL, 'lse_res1', 'worker.status', ?, ?)",
          )
          .bind(JSON.stringify({ state: "working" }), TS),
      ),
    );
    await writeRelayAgentStatus(db, "mac-a", true);
    const svc = createConsoleService(db);

    const muse = await svc.agent("res-muse");
    expect(muse.agent.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(muse.agent.active).toBe(2);
    expect(muse.leases.map((l) => l.id).sort()).toEqual(["lse_res1", "lse_res2"]);
    expect(muse.events).toHaveLength(50);
    expect(muse.events.every((e) => e.agent_id === "res-muse")).toBe(true);
    const seqs = muse.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));

    const api = await svc.agent("res-claude-api");
    expect(api.leases).toEqual([]);
    expect(api.events.map((e) => e.type)).toEqual([
      "lease.released",
      "worker.status",
      "lease.acquired",
    ]);
    expect(api.events[0]?.task_title).toBe("終わった作業");
    expect(api.events[0]?.host_id).toBe("cloud");

    const macA = await svc.host("mac-a");
    expect(macA.leases.map((l) => l.id)).toEqual([]);
    expect(macA.host.active).toBe(0);
    expect(macA.host.connected).toBe(true);
    expect(macA.events.map((e) => e.agent_id)).toEqual([]);

    const cloud = await svc.host("cloud");
    expect(cloud.leases).toEqual([]);
    expect(cloud.host.connected).toBeNull();
    expect(cloud.events.map((e) => e.type)).toEqual([
      "lease.released",
      "worker.status",
      "lease.acquired",
    ]);
    await expect(svc.agent("res-none")).rejects.toBeTruthy();
    await expect(svc.host("res-none")).rejects.toBeTruthy();

    // lease と出来事の引き方が索引を使うこと (EXPLAIN QUERY PLAN)
    const plan = async (sql: string, bind: string): Promise<string> => {
      const { results } = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(bind)
        .all<{ detail: string }>();
      return results.map((r) => r.detail).join("\n");
    };
    expect(
      await plan(
        "SELECT * FROM leases WHERE status = 'active' AND agent_id = ? ORDER BY acquired_at",
        "res-muse",
      ),
    ).toContain("leases_agent_active");
    expect(
      await plan(
        "SELECT * FROM leases WHERE status = 'active' AND host_id = ? ORDER BY acquired_at",
        "mac-a",
      ),
    ).toContain("leases_host_active");
    expect(
      await plan(
        "SELECT id FROM leases WHERE status IN ('active', 'released') AND agent_id = ?",
        "res-muse",
      ),
    ).toContain("leases_agent_active");
    expect(
      await plan(
        "SELECT id FROM leases WHERE status IN ('active', 'released') AND host_id = ?",
        "mac-a",
      ),
    ).toContain("leases_host_active");
    expect(
      await plan(
        `SELECT e.*, t.title AS task_title, l.agent_id AS agent_id, l.host_id AS host_id,
                l.agent_id AS agent_id
         FROM events AS e INDEXED BY events_lease
         JOIN leases l ON l.id = e.lease_id
         LEFT JOIN tasks t ON t.id = COALESCE(e.task_id, l.task_id)
         WHERE e.lease_id IN (?) AND (e.type LIKE 'lease.%' OR e.type = 'worker.status')
         ORDER BY e.seq DESC LIMIT 50`,
        "lse_res1",
      ),
    ).toContain("events_lease");
  });
});

describe("D1 の値の数の上限 (1文100個まで)", () => {
  it("値を101個結ぶと落ち、100個なら通る", () => {
    const values = Array.from({ length: 101 }, (_, i) => i);
    expect(() => env.DB.prepare("SELECT 1").bind(...values)).toThrow(/too many SQL variables/);
    expect(() => env.DB.prepare("SELECT 1").bind(...values.slice(0, 100))).not.toThrow();
  });

  it("lease が120件あっても snapshot の leases が読める (IN の分割)", async () => {
    const ts = "2026-03-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('d1lim-proj', 'd1lim', NULL, '{}', 'active', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('d1lim-exec', 'claude', 'd1lim', NULL, '[]', '[]', NULL, '{}', 1, 10, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    const statements = Array.from({ length: 120 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES (?, 'd1lim-exec', 'd1lim-proj', NULL, 'active', '{}', ?, ?)",
      ).bind(`lse_d1lim${String(i).padStart(4, "0")}`, ts, ts),
    );
    await env.DB.batch(statements);
    try {
      const svc = createConsoleService(env.DB);
      const leases = await svc.leases();
      expect(leases.filter((l) => l.id.startsWith("lse_d1lim"))).toHaveLength(120);
      const detail = await svc.agent("d1lim-exec");
      expect(detail.leases).toHaveLength(120);
    } finally {
      await env.DB.prepare("DELETE FROM leases WHERE id LIKE 'lse_d1lim%'").run();
      await env.DB.prepare("DELETE FROM agents WHERE id = 'd1lim-exec'").run();
      await env.DB.prepare("DELETE FROM projects WHERE id = 'd1lim-proj'").run();
    }
  });
});
