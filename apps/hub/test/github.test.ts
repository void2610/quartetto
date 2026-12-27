// GitHub webhook と、プロジェクトのアーカイブ・再送のテスト
import { createHmac, generateKeyPairSync } from "node:crypto";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { createAppJwt, redeliverFailedDeliveries } from "../src/github-app.js";
import {
  ciFromSuites,
  isVerifyBranch,
  nextPrState,
  reconcilePrs,
  summarizeBody,
  verifyStatusOf,
} from "../src/routes/github.js";
import { wrapD1Database } from "./d1-limit.js";
import { PROJECT_CONFIG, projectBody } from "./fixtures.js";
import { applyMigrations, recordReads } from "./read-cost.js";

const TOKEN = "test-token";
const SECRET = "test-webhook-secret";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1_PEM = privateKey.export({ type: "pkcs1", format: "pem" }) as string;

let mf: Miniflare;
let env: Env;
let db: D1Database;
const app = createApp();

async function req(
  path: string,
  init: RequestInit = {},
  withAuth = true,
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  if (withAuth) headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let deliveryCounter = 0;

async function webhook(
  event: string,
  payload: Record<string, unknown>,
  opts: { signature?: string | null; delivery?: string; contentType?: string } = {},
): Promise<{ status: number; body: unknown }> {
  const raw = JSON.stringify(payload);
  const signature =
    opts.signature === undefined
      ? `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`
      : opts.signature;
  const headers: Record<string, string> = {
    "Content-Type": opts.contentType ?? "application/json",
    "X-GitHub-Event": event,
    "X-GitHub-Delivery": opts.delivery ?? `delivery-${++deliveryCounter}`,
  };
  if (signature) headers["X-Hub-Signature-256"] = signature;
  const res = await app.request("/v1/github/webhook", { method: "POST", headers, body: raw }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function prPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "opened",
    repository: { id: 42, full_name: "sample-team/demo" },
    pull_request: {
      number: 7,
      title: "テスト PR",
      body: "本文です",
      merged: false,
      html_url: "https://github.com/sample-team/demo/pull/7",
      head: { ref: "work/tsk_demo", sha: "abc123" },
    },
    ...extra,
  };
}

async function prState(ref: string): Promise<string | null> {
  const res = await req("/v1/prs");
  const items = (res.body as { items: { ref: string; state: string | null }[] }).items;
  return items.find((i) => i.ref === ref)?.state ?? null;
}

async function prData(ref: string): Promise<Record<string, unknown> | null> {
  const res = await req("/v1/prs");
  const items = (res.body as { items: { ref: string; data: Record<string, unknown> }[] }).items;
  return items.find((i) => i.ref === ref)?.data ?? null;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-github-test" },
  });
  db = wrapD1Database(await mf.getD1Database("DB"));
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: TOKEN,
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: PKCS1_PEM,
  };
  await req("/v1/projects/demo", {
    method: "PUT",
    body: JSON.stringify(projectBody("Demo", "sample-team/demo")),
  });
  await req("/v1/projects/old", {
    method: "PUT",
    body: JSON.stringify(projectBody("Old", "sample-team/old")),
  });
  await req("/v1/projects/old/archive", { method: "POST", body: "{}" });
});

afterAll(async () => {
  await mf.dispose();
});

describe("署名と形式", () => {
  it("署名が正しければ 202 で処理する", async () => {
    const res = await webhook("pull_request", prPayload());
    expect(res.status).toBe(202);
    expect(await prState("sample-team/demo#7")).toBe("open");
  });

  it("署名が誤っていれば 401 で何も書かない", async () => {
    const res = await webhook("pull_request", prPayload({ action: "closed" }), {
      signature: `sha256=${"0".repeat(64)}`,
    });
    expect(res.status).toBe(401);
    expect(await prState("sample-team/demo#7")).toBe("open");
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM github_deliveries WHERE event = 'pull_request'")
      .first<{ n: number }>();
    // 正しい署名で届いた分だけが登録されている
    expect(row?.n).toBe(1);
  });

  it("GET は 405、Content-Type が違えば 415、JSON でなければ 400", async () => {
    const get = await app.request("/v1/github/webhook", { method: "GET" }, env);
    expect(get.status).toBe(405);
    const wrongType = await webhook("pull_request", prPayload(), { contentType: "text/plain" });
    expect(wrongType.status).toBe(415);
    const raw = "not json";
    const badJson = await app.request(
      "/v1/github/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "pull_request",
          "X-Hub-Signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`,
        },
        body: raw,
      },
      env,
    );
    expect(badJson.status).toBe(400);
  });

  it("対象外のイベントは 200 で捨てる", async () => {
    const res = await webhook("ping", { zen: "hi" });
    expect(res.status).toBe(200);
  });

  it("何も書かない配信は重複防止の登録もしない", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["pull_request", prPayload({ action: "labeled" })],
      ["issue_comment", { action: "created", repository: { full_name: "sample-team/demo" } }],
      [
        "check_run",
        {
          action: "completed",
          repository: { full_name: "sample-team/demo" },
          check_run: { head_sha: "abc", check_suite: { head_branch: "main" } },
        },
      ],
      ["status", { state: "pending", repository: { full_name: "sample-team/demo" } }],
    ];
    for (const [index, [event, payload]] of cases.entries()) {
      const delivery = `ignored-${index}`;
      const res = await webhook(event, payload, { delivery });
      expect(res.status).toBeGreaterThanOrEqual(200);
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM github_deliveries WHERE delivery_id = ?")
        .bind(delivery)
        .first<{ n: number }>();
      expect(row?.n).toBe(0);
    }
  });
});

describe("同じ配信の2回目", () => {
  it("2回目は duplicate で、状態は変わらない", async () => {
    const payload = prPayload({
      action: "closed",
      pull_request: {
        number: 8,
        title: "閉じる PR",
        body: "",
        merged: true,
        html_url: "https://github.com/sample-team/demo/pull/8",
        head: { ref: "work/x", sha: "def456" },
      },
    });
    const first = await webhook("pull_request", payload, { delivery: "dup-1" });
    expect(first.status).toBe(202);
    expect(await prState("sample-team/demo#8")).toBe("merged");
    const second = await webhook("pull_request", payload, { delivery: "dup-1" });
    expect(second.status).toBe(202);
    expect((second.body as { duplicate?: boolean }).duplicate).toBe(true);
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM github_deliveries WHERE delivery_id = 'dup-1'")
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });
});

describe("登録ゲート", () => {
  it("未登録のリポジトリは 202 で捨て、記録しない", async () => {
    const payload = prPayload();
    (payload.repository as { full_name: string }).full_name = "someone/unknown";
    const res = await webhook("pull_request", payload);
    expect(res.status).toBe(202);
    expect((res.body as { ignored?: string }).ignored).toBe("repo_not_registered");
    expect(await prState("someone/unknown#7")).toBeNull();
  });

  it("未登録のリポジトリでも、タスクに結んだ PR (artifact があるもの) は状態を追う", async () => {
    const ts = "2026-12-04T00:00:00.000Z";
    await db
      .prepare(
        "INSERT INTO artifacts (id, kind, ref, state, data, created_at, updated_at) VALUES ('lib-3', 'pr', 'someone/lib#3', 'open', '{}', ?, ?)",
      )
      .bind(ts, ts)
      .run();
    const payload = prPayload({ action: "closed" });
    (payload.repository as { full_name: string }).full_name = "someone/lib";
    Object.assign(payload.pull_request as Record<string, unknown>, { number: 3, merged: true });
    const res = await webhook("pull_request", payload);
    expect(res.status).toBe(202);
    expect((res.body as { ignored?: string }).ignored).toBeUndefined();
    expect(await prState("someone/lib#3")).toBe("merged");
    expect((await prData("someone/lib#3"))?.project_id).toBeUndefined();
  });

  it("archived のプロジェクトのリポジトリは捨てる", async () => {
    const payload = prPayload();
    (payload.repository as { full_name: string }).full_name = "sample-team/old";
    const res = await webhook("pull_request", payload);
    expect(res.status).toBe(202);
    expect(await prState("sample-team/old#7")).toBeNull();
  });
});

describe("state 遷移", () => {
  it("純粋関数の遷移表", () => {
    expect(nextPrState(null, { kind: "pull_request", action: "opened" })).toBe("open");
    expect(
      nextPrState("open", { kind: "review", action: "submitted", reviewState: "approved" }),
    ).toBe("approved");
    expect(
      nextPrState("approved", {
        kind: "review",
        action: "submitted",
        reviewState: "changes_requested",
      }),
    ).toBe("changes_requested");
    expect(nextPrState("changes_requested", { kind: "review", action: "dismissed" })).toBe("open");
    expect(nextPrState("open", { kind: "check_suite", conclusion: "failure" })).toBe("ci_failing");
    expect(nextPrState("ci_failing", { kind: "check_suite", conclusion: "success" })).toBe("open");
    expect(nextPrState("approved", { kind: "status", state: "failure" })).toBe("ci_failing");
    expect(nextPrState("ci_failing", { kind: "status", state: "success" })).toBe("open");
    expect(nextPrState("open", { kind: "status", state: "pending" })).toBe("open");
    expect(nextPrState("open", { kind: "pull_request", action: "closed", merged: true })).toBe(
      "merged",
    );
    expect(nextPrState("open", { kind: "pull_request", action: "closed", merged: false })).toBe(
      "closed",
    );
    expect(
      nextPrState("merged", { kind: "review", action: "submitted", reviewState: "approved" }),
    ).toBe("merged");
    expect(nextPrState("merged", { kind: "pull_request", action: "synchronize" })).toBe("open");
    expect(nextPrState("open", { kind: "pull_request", action: "edited" })).toBe("open");
  });

  it("webhook の流れで遷移する", async () => {
    const ref = "sample-team/demo#9";
    const base = prPayload();
    (base.pull_request as { number: number }).number = 9;
    await webhook("pull_request", base);
    expect(await prState(ref)).toBe("open");
    await webhook("pull_request_review", {
      action: "submitted",
      repository: { id: 42, full_name: "sample-team/demo" },
      review: { state: "approved" },
      pull_request: base.pull_request as Record<string, unknown>,
    });
    expect(await prState(ref)).toBe("approved");
    await webhook("check_suite", {
      action: "completed",
      repository: { id: 42, full_name: "sample-team/demo" },
      check_suite: { conclusion: "failure", head_sha: "abc123", pull_requests: [{ number: 9 }] },
    });
    expect(await prState(ref)).toBe("ci_failing");
    await webhook("status", {
      state: "success",
      sha: "abc123",
      repository: { id: 42, full_name: "sample-team/demo" },
    });
    expect(await prState(ref)).toBe("open");
  });

  it("下書きかどうかと、いまの head の CI の結果を覚える", async () => {
    const ref = "sample-team/demo#21";
    const repository = { id: 42, full_name: "sample-team/demo" };
    const opened = prPayload();
    Object.assign(opened.pull_request as Record<string, unknown>, {
      number: 21,
      draft: true,
      head: { ref: "work/ci", sha: "ci001" },
    });
    await webhook("pull_request", opened);
    expect((await prData(ref))?.draft).toBe(true);

    await webhook("check_suite", {
      action: "completed",
      repository,
      check_suite: { conclusion: "success", head_sha: "ci001", pull_requests: [{ number: 21 }] },
    });
    expect((await prData(ref))?.ci).toBe("passed");

    // push で head が動いたら、CI のあるリポジトリなので実行中に戻る。下書きも外れる
    const pushed = prPayload({ action: "synchronize" });
    Object.assign(pushed.pull_request as Record<string, unknown>, {
      number: 21,
      draft: false,
      head: { ref: "work/ci", sha: "ci002" },
    });
    await webhook("pull_request", pushed);
    expect(await prData(ref)).toMatchObject({ ci: "pending", draft: false });

    // 古い head の CI の結果では、いまの head の CI を上書きしない
    await webhook("check_suite", {
      action: "completed",
      repository,
      check_suite: { conclusion: "failure", head_sha: "ci001", pull_requests: [{ number: 21 }] },
    });
    expect((await prData(ref))?.ci).toBe("pending");
    expect(await prState(ref)).toBe("open");

    await webhook("check_suite", {
      action: "completed",
      repository,
      check_suite: { conclusion: "failure", head_sha: "ci002", pull_requests: [{ number: 21 }] },
    });
    expect((await prData(ref))?.ci).toBe("failed");
  });

  it("CI が通ったときだけ pr.ci を出す (同じ結果が重なっても1回)", async () => {
    const ref = "sample-team/demo#22";
    const repository = { id: 42, full_name: "sample-team/demo" };
    const opened = prPayload();
    Object.assign(opened.pull_request as Record<string, unknown>, {
      number: 22,
      head: { ref: "work/ci-pass", sha: "cp001" },
    });
    await webhook("pull_request", opened);
    const passed = {
      action: "completed",
      repository,
      check_suite: { conclusion: "success", head_sha: "cp001", pull_requests: [{ number: 22 }] },
    };
    await webhook("check_suite", passed);
    await webhook("check_suite", { ...passed, check_suite: { ...passed.check_suite } });
    const events = await req("/v1/events?limit=500");
    const ciEvents = (
      events.body as { items: { type: string; payload: Record<string, unknown> }[] }
    ).items.filter((e) => e.type === "pr.ci" && e.payload.ref === ref);
    expect(ciEvents.map((e) => e.payload)).toEqual([{ ref, ci: "passed", state: "open" }]);
  });

  it("CI の観測時刻は結果が変わったときだけ新しくなる", async () => {
    const ref = "sample-team/demo#23";
    const repository = { id: 42, full_name: "sample-team/demo" };
    const sha = "a".repeat(40);
    const opened = prPayload();
    Object.assign(opened.pull_request as Record<string, unknown>, {
      number: 23,
      head: { ref: "work/ci-observed", sha },
    });
    await webhook("pull_request", opened);
    const suite = (conclusion: string) => ({
      action: "completed",
      repository,
      check_suite: { conclusion, head_sha: sha, pull_requests: [{ number: 23 }] },
    });
    const zero = Date.now() + 1000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(zero);
      await webhook("check_suite", suite("success"));
      expect(await prData(ref)).toMatchObject({
        ci: "passed",
        ci_observed_at: new Date(zero).toISOString(),
      });
      // 同じ結果の再実行では書かず、観測時刻はその結果を最初に見た時刻のまま
      vi.setSystemTime(zero + 60_000);
      await webhook("check_suite", suite("success"));
      expect(await prData(ref)).toMatchObject({
        ci: "passed",
        ci_observed_at: new Date(zero).toISOString(),
      });
      vi.setSystemTime(zero + 120_000);
      await webhook("check_suite", suite("failure"));
      expect(await prData(ref)).toMatchObject({
        ci: "failed",
        ci_observed_at: new Date(zero + 120_000).toISOString(),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ciFromSuites", () => {
  it("コミットの suite がすべて成功で終わったときだけ通ったとし、走っている suite があれば待ち、失敗があれば失敗にする", () => {
    const done = { status: "completed", conclusion: "success", latest_check_runs_count: 1 };
    const running = { status: "in_progress", conclusion: null, latest_check_runs_count: 2 };
    const failed = { status: "completed", conclusion: "failure", latest_check_runs_count: 1 };
    // 走らせる中身の無いほかの App の suite は queued のまま残るので数えない
    const empty = { status: "queued", conclusion: null, latest_check_runs_count: 0 };
    expect(ciFromSuites([done, empty])).toBe("passed");
    expect(ciFromSuites([done, running])).toBe("pending");
    expect(ciFromSuites([done, running, failed])).toBe("failed");
  });
});

describe("要約", () => {
  it("summarizeBody は500文字に切り、秘密の行を落とす", () => {
    const body = `通常の行\nトークン ghp_1234567890 を含む行\n${"あ".repeat(600)}`;
    const summary = summarizeBody(body);
    expect(summary.length).toBeLessThanOrEqual(500 + "…（省略）".length);
    expect(summary.endsWith("…（省略）")).toBe(true);
    expect(summary).not.toContain("ghp_");
    expect(summarizeBody("短い")).toBe("短い");
    expect(summarizeBody(null)).toBe("");
  });

  it("webhook で保存される本文に全文と秘密が残らない", async () => {
    const longBody = `概要\n秘密 sk-abcdefg を含む行\n${"x".repeat(700)}末尾の印字TAIL`;
    const payload = prPayload();
    (payload.pull_request as { number: number }).number = 10;
    (payload.pull_request as { body: string }).body = longBody;
    await webhook("pull_request", payload);
    const data = await prData("sample-team/demo#10");
    const saved = String(data?.body ?? "");
    expect(saved).not.toContain("TAIL");
    expect(saved).not.toContain("sk-");
    expect(saved.length).toBeLessThanOrEqual(500 + "…（省略）".length);
  });
});

describe("repo_changed", () => {
  async function repoChangedEvents(): Promise<{ payload: Record<string, unknown> }[]> {
    const events = await req("/v1/events?limit=500");
    const items = (events.body as { items: { type: string; payload: Record<string, unknown> }[] })
      .items;
    return items.filter((e) => e.type === "project.repo_changed");
  }

  it("repository イベントで projects は変わらず、イベントだけ残る", async () => {
    const before = await req("/v1/projects/demo");
    const res = await webhook("repository", {
      action: "renamed",
      repository: {
        id: 42,
        name: "demo-renamed",
        full_name: "sample-team/demo-renamed",
        owner: { login: "sample-team" },
      },
      changes: { repository: { name: { from: "demo" } } },
    });
    expect(res.status).toBe(202);
    const after = await req("/v1/projects/demo");
    expect((after.body as { repo: string }).repo).toBe((before.body as { repo: string }).repo);
    const changed = await repoChangedEvents();
    expect(changed.some((e) => e.payload.repo === "sample-team/demo")).toBe(true);
  });

  it("renamed は変更前の名前 (changes.repository.name.from) から引ける", async () => {
    const before = (await repoChangedEvents()).length;
    const res = await webhook("repository", {
      action: "renamed",
      repository: {
        id: 42,
        name: "demo2",
        full_name: "sample-team/demo2",
        owner: { login: "sample-team" },
      },
      changes: { repository: { name: { from: "demo" } } },
    });
    expect(res.status).toBe(202);
    const changed = await repoChangedEvents();
    expect(changed.length).toBe(before + 1);
    const last = changed[changed.length - 1];
    expect(last?.payload.repo).toBe("sample-team/demo");
    expect(last?.payload.from).toBe("sample-team/demo");
    expect(last?.payload.to).toBe("sample-team/demo2");
  });

  it("未登録のリポジトリの repository イベントは捨てる", async () => {
    const before = (await repoChangedEvents()).length;
    const res = await webhook("repository", {
      action: "archived",
      repository: {
        id: 99,
        name: "else",
        full_name: "someone/else",
        owner: { login: "someone" },
      },
    });
    expect(res.status).toBe(202);
    expect((res.body as { ignored?: string }).ignored).toBe("repo_not_registered");
    expect((await repoChangedEvents()).length).toBe(before);
  });

  it("installation_repositories は added / removed の配列ごとに、登録済みだけ記録する", async () => {
    const before = (await repoChangedEvents()).length;
    const added = await webhook("installation_repositories", {
      action: "added",
      repositories_added: [
        { id: 42, full_name: "sample-team/demo" },
        { id: 99, full_name: "someone/else" },
      ],
      repositories_removed: [],
    });
    expect(added.status).toBe(202);
    const removed = await webhook("installation_repositories", {
      action: "removed",
      repositories_added: [],
      repositories_removed: [{ id: 42, full_name: "sample-team/demo" }],
    });
    expect(removed.status).toBe(202);
    const changed = (await repoChangedEvents()).slice(before);
    expect(changed.length).toBe(2);
    expect(changed[0]?.payload.repo).toBe("sample-team/demo");
    expect(changed[0]?.payload.action).toBe("added");
    expect(changed[1]?.payload.repo).toBe("sample-team/demo");
    expect(changed[1]?.payload.action).toBe("removed");
  });
});

describe("プロジェクトのアーカイブと project_archived", () => {
  it("App が入っていなければ 422 app_not_installed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not found", { status: 404 })),
    );
    const res = await req("/v1/projects", {
      method: "POST",
      body: JSON.stringify({ name: "New", repo: "sample-team/newrepo", config: PROJECT_CONFIG }),
    });
    expect(res.status).toBe(422);
    expect((res.body as { error: { code: string } }).error.code).toBe("app_not_installed");
    vi.unstubAllGlobals();
  });

  it("App が入っていれば 201、重複 repo は 409 で既存 id を返す", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    const res = await req("/v1/projects", {
      method: "POST",
      body: JSON.stringify({ name: "New", repo: "sample-team/newrepo", config: PROJECT_CONFIG }),
    });
    expect(res.status).toBe(201);
    expect((res.body as { status: string }).status).toBe("active");
    const dup = await req("/v1/projects", {
      method: "POST",
      body: JSON.stringify({ name: "New2", repo: "sample-team/newrepo", config: PROJECT_CONFIG }),
    });
    expect(dup.status).toBe(409);
    expect(
      (dup.body as { error: { details: { existing_id?: string } } }).error.details.existing_id,
    ).toBe((res.body as { id: string }).id);
    vi.unstubAllGlobals();
  });

  it("repo の形式が違えば 400", async () => {
    const res = await req("/v1/projects", {
      method: "POST",
      body: JSON.stringify({ name: "Bad", repo: "no-slash", config: PROJECT_CONFIG }),
    });
    expect(res.status).toBe(400);
  });

  it("archive は 200、2回目は 409 project_archived、archived には lease を出さない", async () => {
    const first = await req("/v1/projects/demo/archive", { method: "POST", body: "{}" });
    expect(first.status).toBe(200);
    expect((first.body as { status: string }).status).toBe("archived");
    const second = await req("/v1/projects/demo/archive", { method: "POST", body: "{}" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("project_archived");
    await req("/v1/agents/mac-a", {
      method: "PUT",
      body: JSON.stringify({
        kind: "claude",
        name: "mac-a",
        pool_id: null,
        needs: ["tool:claude"],
        abilities: ["coding"],
        max_concurrency: null,
        config: {},
        enabled: true,
        sort_order: 10,
      }),
    });
    await req("/v1/hosts/mac-a", {
      method: "PUT",
      body: JSON.stringify({
        name: "mac-a",
        start: "relay",
        labels: ["tool:claude"],
        max_concurrency: null,
        one_lease_per_project: true,
        config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
        enabled: true,
        sort_order: 10,
      }),
    });
    const lease = await req("/v1/leases", {
      method: "POST",
      body: JSON.stringify({ project_id: "demo", agent_id: "mac-a" }),
    });
    expect(lease.status).toBe(409);
    expect((lease.body as { error: { code: string } }).error.code).toBe("project_archived");
  });
});

describe("再送と App JWT", () => {
  it("createAppJwt は RS256 で iss と寿命を持つ (PKCS#1 を包む)", async () => {
    const jwt = await createAppJwt("123456", PKCS1_PEM, 1_700_000_000);
    const [header, payload] = jwt.split(".");
    const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    expect(decode(header ?? "").alg).toBe("RS256");
    const claims = decode(payload ?? "");
    expect(claims.iss).toBe("123456");
    expect(claims.exp - claims.iat).toBe(600);
  });

  it("失敗した未処理の配信だけ再送する", async () => {
    await db
      .prepare(
        "INSERT INTO github_deliveries (delivery_id, event, received_at) VALUES ('guid-seen', 'pull_request', '2026-11-28T00:00:00.000Z')",
      )
      .run();
    const calls: string[] = [];
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/app/hook/deliveries?")) {
        return new Response(
          JSON.stringify([
            { id: 11, guid: "guid-new", status: "failed" },
            { id: 12, guid: "guid-seen", status: "failed" },
            { id: 13, guid: "guid-ok", status: "success" },
          ]),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 202 });
    };
    const result = await redeliverFailedDeliveries(env, mockFetch);
    expect(result.redelivered).toBe(1);
    expect(calls.some((u) => u.includes("/app/hook/deliveries/11/attempts"))).toBe(true);
    expect(calls.some((u) => u.includes("/app/hook/deliveries/12/attempts"))).toBe(false);
    expect(calls.some((u) => u.includes("/app/hook/deliveries/13/attempts"))).toBe(false);
  });
});

describe("PR artifact とプロジェクトの結びつけ", () => {
  interface PrItem {
    ref: string;
    state: string | null;
    project_id: string | null;
    project_repo: string | null;
    data: Record<string, unknown>;
  }

  async function prItem(ref: string): Promise<PrItem | null> {
    const res = await req("/v1/prs");
    const items = (res.body as { items: PrItem[] }).items;
    return items.find((i) => i.ref === ref) ?? null;
  }

  it("webhook が作る PR artifact に project_id が入り、GET /v1/prs で返る", async () => {
    // demo はアーカイブのテストで archived になっているため、この検証専用の project を使う
    await req("/v1/projects/link", {
      method: "PUT",
      body: JSON.stringify(projectBody("Link", "sample-team/link")),
    });
    const res = await webhook("pull_request", {
      action: "opened",
      repository: { id: 43, full_name: "sample-team/link" },
      pull_request: {
        number: 3,
        title: "結びつけ確認 PR",
        body: "本文",
        merged: false,
        html_url: "https://github.com/sample-team/link/pull/3",
        head: { ref: "work/tsk_link", sha: "link123" },
      },
    });
    expect(res.status).toBe(202);
    const item = await prItem("sample-team/link#3");
    expect(item?.project_id).toBe("link");
    expect(item?.project_repo).toBe("sample-team/link");
    expect(item?.data.project_id).toBe("link");
  });

  it("check_suite の状態更新でも project_id が補われ、GET /v1/prs で返る", async () => {
    // 先に作った想定の artifact (project_id なし) を直接入れる
    await db
      .prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES ('art_link5', NULL, NULL, 'pr', 'sample-team/link#5', 'open', ?, '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z')",
      )
      .bind(
        JSON.stringify({
          repo: "sample-team/link",
          number: 5,
          title: "先行 PR",
          body: "",
          branch: "work/x",
          head_sha: "linksha5",
          url: "",
        }),
      )
      .run();
    const res = await webhook("check_suite", {
      action: "completed",
      repository: { id: 43, full_name: "sample-team/link" },
      check_suite: { head_sha: "linksha5", conclusion: "failure", pull_requests: [] },
    });
    expect(res.status).toBe(202);
    expect(await prState("sample-team/link#5")).toBe("ci_failing");
    const item = await prItem("sample-team/link#5");
    expect(item?.data.project_id).toBe("link");
    expect(item?.project_id).toBe("link");
    expect(item?.project_repo).toBe("sample-team/link");
  });
});

describe("PR の状態の突き合わせ", () => {
  const ts = "2026-12-04T00:00:00.000Z";
  async function seed(number: number, state: string, extra: Record<string, unknown> = {}) {
    const { synced_at: syncedAt, data_synced_at: dataSyncedAt, ...rest } = extra;
    const data = {
      repo: "sample-team/recon",
      number,
      title: `PR ${number}`,
      head_sha: `sha${number}`,
      url: "",
      draft: false,
      ...rest,
      ...(typeof dataSyncedAt === "string" ? { synced_at: dataSyncedAt } : {}),
    };
    await db
      .prepare(
        "INSERT INTO artifacts (id, kind, ref, state, data, created_at, updated_at, synced_at) VALUES (?, 'pr', ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        `recon-${number}`,
        `sample-team/recon#${number}`,
        state,
        JSON.stringify(data),
        ts,
        ts,
        typeof syncedAt === "string" ? syncedAt : null,
      )
      .run();
  }
  const row = (number: number) =>
    db
      .prepare("SELECT state, data, updated_at, synced_at FROM artifacts WHERE ref = ?")
      .bind(`sample-team/recon#${number}`)
      .first<{ state: string; data: string; updated_at: string; synced_at: string | null }>();

  function ghMock(pulls: Record<number, Record<string, unknown>>, calls: string[]) {
    return async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/installation")) return Response.json({ id: 9 });
      if (url.includes("/access_tokens")) return Response.json({ token: "tok" });
      const m = url.match(/\/pulls\/(\d+)$/);
      const pull = m ? pulls[Number(m[1])] : undefined;
      return pull ? Response.json(pull) : new Response("{}", { status: 404 });
    };
  }

  it("マージ済みの取りこぼしだけを書き直し、合っている PR は updated_at を動かさず、件数を絞る", async () => {
    await db.prepare("DELETE FROM artifacts WHERE kind = 'pr'").run();
    await seed(1, "ci_failing"); // 実際は merged
    await seed(2, "open"); // 合っている
    await seed(3, "open", { synced_at: "2026-12-05T00:00:00.000Z" }); // 確かめたばかり
    await seed(4, "approved", { head_sha: "old" }); // head が動いていた
    await seed(5, "open", { synced_at: "2026-12-03T00:00:00.000Z" });
    const calls: string[] = [];
    const fetchFn = ghMock(
      {
        1: { state: "closed", merged: true, title: "PR 1", head: { sha: "sha1" } },
        2: { state: "open", merged: false, title: "PR 2", head: { sha: "sha2" } },
        3: { state: "closed", merged: true, title: "PR 3", head: { sha: "sha3" } },
        4: { state: "open", merged: false, title: "PR 4", head: { sha: "new" } },
        5: { state: "open", merged: false, title: "PR 5", head: { sha: "sha5" } },
      },
      calls,
    );
    const result = await reconcilePrs(env, fetchFn, 3);
    // synced_at の無い 1・2・4 を先に確かめ、3・5 は残る
    expect(result).toEqual({ checked: 3, corrected: 2 });
    expect((await row(1))?.state).toBe("merged");
    const two = await row(2);
    expect(two?.state).toBe("open");
    expect(two?.updated_at).toBe(ts);
    expect(two?.synced_at).toBeTruthy();
    expect(JSON.parse(two?.data ?? "{}").synced_at).toBeUndefined();
    expect((await row(4))?.state).toBe("open");
    expect(JSON.parse((await row(4))?.data ?? "{}").head_sha).toBe("new");
    expect((await row(3))?.state).toBe("open");
    expect(calls.filter((u) => u.includes("/pulls/")).length).toBe(3);
    const ev = await db
      .prepare("SELECT payload FROM events WHERE type = 'pr.reconciled'")
      .all<{ payload: string }>();
    expect(ev.results.map((e) => JSON.parse(e.payload).ref)).toContain("sample-team/recon#1");
    // 次の回は確かめていない 5 と、確かめた時刻の古い順の続きから
    calls.length = 0;
    await reconcilePrs(env, fetchFn, 3);
    expect(calls.some((u) => u.endsWith("/pulls/5"))).toBe(true);
  });

  it("古い data.synced_at を読み替え、列に値が入った後は列を優先する", async () => {
    await db.prepare("DELETE FROM artifacts WHERE kind = 'pr'").run();
    const recent = new Date(Date.now() - 10 * 60_000).toISOString();
    await seed(1, "open", { data_synced_at: recent }); // 古い data でも30分以内なら外す
    await seed(2, "open", { data_synced_at: "2026-12-03T00:00:00.000Z" });
    await seed(4, "open", {
      synced_at: "2026-12-02T00:00:00.000Z",
      data_synced_at: recent,
    }); // 列があれば古い data より列を優先する
    await seed(5, "open", { data_synced_at: "2026-12-04T00:00:00.000Z" });
    const calls: string[] = [];
    const fetchFn = ghMock(
      {
        1: { state: "open", merged: false, title: "PR 1", head: { sha: "sha1" } },
        2: { state: "open", merged: false, title: "PR 2", head: { sha: "sha2" } },
        4: { state: "open", merged: false, title: "PR 4", head: { sha: "sha4" } },
        5: { state: "open", merged: false, title: "PR 5", head: { sha: "sha5" } },
      },
      calls,
    );
    expect(await reconcilePrs(env, fetchFn, 2)).toEqual({ checked: 2, corrected: 0 });
    // 列の古い4、古い data の2の順で、5は件数で残り、1は30分の間引きで外れる
    expect(calls.filter((u) => u.includes("/pulls/")).map((u) => u.split("/").at(-1))).toEqual([
      "4",
      "2",
    ]);
    const two = await row(2);
    expect(two?.synced_at).toBeTruthy();
    expect(JSON.parse(two?.data ?? "{}").synced_at).toBe("2026-12-03T00:00:00.000Z");
    expect((await row(4))?.synced_at).not.toBe("2026-12-02T00:00:00.000Z");
    expect((await row(1))?.synced_at).toBeNull();
    expect((await row(5))?.synced_at).toBeNull();

    calls.length = 0;
    expect(await reconcilePrs(env, fetchFn, 3)).toEqual({ checked: 1, corrected: 0 });
    // 2は古い data が残っていても、入った列の時刻で間引かれる
    expect(calls.filter((u) => u.includes("/pulls/")).map((u) => u.split("/").at(-1))).toEqual([
      "5",
    ]);
    expect((await row(5))?.synced_at).toBeTruthy();
  });

  it("data に repo・number の無い PR も、ref から読んで突き合わせる", async () => {
    await db.prepare("DELETE FROM artifacts WHERE kind = 'pr'").run();
    await db
      .prepare(
        "INSERT INTO artifacts (id, kind, ref, state, data, created_at, updated_at) VALUES ('recon-9', 'pr', 'sample-team/recon#9', 'open', '{}', ?, ?)",
      )
      .bind(ts, ts)
      .run();
    const calls: string[] = [];
    const fetchFn = ghMock(
      { 9: { state: "closed", merged: true, title: "PR 9", head: { sha: "sha9" } } },
      calls,
    );
    expect(await reconcilePrs(env, fetchFn, 3)).toEqual({ checked: 1, corrected: 1 });
    expect(calls.some((u) => u.endsWith("/repos/sample-team/recon/pulls/9"))).toBe(true);
    const nine = await row(9);
    expect(nine?.state).toBe("merged");
    expect(JSON.parse(nine?.data ?? "{}")).toMatchObject({ repo: "sample-team/recon", number: 9 });
  });

  it("合っている PR の突き合わせは synced_at の1行だけを書く", async () => {
    await db.prepare("DELETE FROM artifacts WHERE kind = 'pr'").run();
    await seed(2, "open");
    const calls: string[] = [];
    const fetchFn = ghMock(
      { 2: { state: "open", merged: false, title: "PR 2", head: { sha: "sha2" } } },
      calls,
    );
    const recorder = recordReads(db);
    expect(await reconcilePrs({ ...env, DB: recorder.db }, fetchFn, 3)).toEqual({
      checked: 1,
      corrected: 0,
    });
    // data を書き直すと式の索引2件まで書くため、列だけの更新で1行に抑える
    expect(recorder.records.reduce((sum, r) => sum + r.rowsWritten, 0)).toBe(1);
    expect((await row(2))?.synced_at).toBeTruthy();
  });

  it("App が未設定なら何もしない", async () => {
    const r = await reconcilePrs({ ...env, GITHUB_APP_ID: undefined } as Env, async () => {
      throw new Error("呼ばない");
    });
    expect(r.corrected).toBe(0);
  });
});

describe("PR とタスク・lease の自動の結びつけ", () => {
  const T1 = "tsk_0123456789abcdef";
  const T2 = "tsk_fedcba9876543210";
  const T3 = "tsk_aaaaaaaaaaaaaaaa";
  const ts = "2026-12-04T00:00:00.000Z";

  async function link(ref: string): Promise<{ task_id: string | null; lease_id: string | null }> {
    const row = await db
      .prepare("SELECT task_id, lease_id FROM artifacts WHERE kind = 'pr' AND ref = ?")
      .bind(ref)
      .first<{ task_id: string | null; lease_id: string | null }>();
    return row as { task_id: string | null; lease_id: string | null };
  }

  function pr(number: number, branch: string, action = "opened"): Record<string, unknown> {
    return {
      action,
      repository: { id: 43, full_name: "sample-team/auto" },
      pull_request: {
        number,
        title: "t",
        body: "",
        merged: false,
        html_url: `https://github.com/sample-team/auto/pull/${number}`,
        head: { ref: branch, sha: `sha${number}` },
      },
    };
  }

  beforeAll(async () => {
    await req("/v1/projects/auto", {
      method: "PUT",
      body: JSON.stringify(projectBody("Auto", "sample-team/auto")),
    });
    await db
      .prepare(
        "INSERT OR IGNORE INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES ('ax', 'claude', 'ax', '[]', '[]', '{}', 1, 10, ?, ?)",
      )
      .bind(ts, ts)
      .run();
    for (const id of [T1, T2, T3]) {
      await db
        .prepare(
          "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, 'auto', 't', ?, ?)",
        )
        .bind(id, ts, ts)
        .run();
    }
    const lease = (id: string, task: string, status: string, ref: object, at: string) =>
      db
        .prepare(
          "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES (?, 'ax', 'auto', ?, ?, ?, ?, ?)",
        )
        .bind(id, task, status, JSON.stringify(ref), at, at)
        .run();
    await lease("lse_0000000000000001", T1, "released", { brief_branch: `work/${T1}` }, ts);
    await lease(
      "lse_000000000000000a",
      T1,
      "active",
      { brief_branch: `work/${T1}-lse_000000000000000a` },
      "2026-12-04T01:00:00Z",
    );
    await lease(
      "lse_000000000000000b",
      T1,
      "active",
      { brief_branch: `work/${T1}-lse_000000000000000b` },
      "2026-12-04T02:00:00Z",
    );
    await lease("lse_00000000000000f2", T2, "active", { brief_branch: "main" }, ts);
  });

  it("work/tsk_… のブランチの PR は、brief_branch が一致する active な lease と結ぶ", async () => {
    await webhook("pull_request", pr(1, `work/${T1}-lse_000000000000000a`));
    expect(await link("sample-team/auto#1")).toEqual({
      task_id: T1,
      lease_id: "lse_000000000000000a",
    });
  });

  it("ブランチの一致する lease が無ければ、そのタスクの active な lease に結ぶ", async () => {
    await webhook("pull_request", pr(2, `work/${T2}`));
    expect(await link("sample-team/auto#2")).toEqual({
      task_id: T2,
      lease_id: "lse_00000000000000f2",
    });
  });

  it("active な lease が無ければ task_id だけ結ぶ", async () => {
    await webhook("pull_request", pr(3, `work/${T3}`));
    expect(await link("sample-team/auto#3")).toEqual({ task_id: T3, lease_id: null });
  });

  it("タスクが Hub に無い・work/ でないブランチは何も結ばない", async () => {
    await webhook("pull_request", pr(4, "work/tsk_00000000deadbeef"));
    await webhook("pull_request", pr(5, "feature/x"));
    await webhook("pull_request", pr(6, "work/tsk_demo"));
    for (const n of [4, 5, 6]) {
      expect(await link(`sample-team/auto#${n}`)).toEqual({ task_id: null, lease_id: null });
    }
  });

  it("lease が返された後に branch 付きの webhook が来ても、結んだ lease_id を消さない", async () => {
    await webhook("pull_request", pr(9, `work/${T1}-lse_000000000000000a`));
    expect(await link("sample-team/auto#9")).toEqual({
      task_id: T1,
      lease_id: "lse_000000000000000a",
    });
    await db.prepare("UPDATE leases SET status = 'released' WHERE task_id = ?").bind(T1).run();
    await webhook("pull_request", pr(9, `work/${T1}-lse_000000000000000a`, "synchronize"));
    expect(await link("sample-team/auto#9")).toEqual({
      task_id: T1,
      lease_id: "lse_000000000000000a",
    });
    await db
      .prepare("UPDATE leases SET status = 'active' WHERE id IN (?, ?)")
      .bind("lse_000000000000000a", "lse_000000000000000b")
      .run();
  });

  it("head のブランチが変わったら結び直し、手動で付け替えたものは変えない", async () => {
    await webhook("pull_request", pr(7, "feature/y"));
    expect((await link("sample-team/auto#7")).task_id).toBeNull();
    await webhook("pull_request", pr(7, `work/${T2}`, "synchronize"));
    expect(await link("sample-team/auto#7")).toEqual({
      task_id: T2,
      lease_id: "lse_00000000000000f2",
    });
    await webhook("pull_request", pr(7, `work/${T1}-lse_000000000000000b`, "synchronize"));
    expect(await link("sample-team/auto#7")).toEqual({
      task_id: T1,
      lease_id: "lse_000000000000000b",
    });

    // 手動で付け替えた後は、ブランチが変わっても動かさない
    await req("/v1/artifacts", {
      method: "PUT",
      body: JSON.stringify({ kind: "pr", ref: "sample-team/auto#7", task_id: T3, lease_id: null }),
    });
    await webhook("pull_request", pr(7, `work/${T2}`, "synchronize"));
    expect(await link("sample-team/auto#7")).toEqual({ task_id: T3, lease_id: null });

    // 先に作った artifact (未結合ではない) も同じ
    await req("/v1/artifacts", {
      method: "PUT",
      body: JSON.stringify({
        kind: "pr",
        ref: "sample-team/auto#8",
        task_id: T2,
        lease_id: "lse_00000000000000f2",
      }),
    });
    await webhook("pull_request", pr(8, `work/${T1}-lse_000000000000000a`));
    expect(await link("sample-team/auto#8")).toEqual({
      task_id: T2,
      lease_id: "lse_00000000000000f2",
    });
  });
});

describe("G-11 の CI verify の記録と読み口", () => {
  const repo = "sample-team/verifyci";
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const checkRun = (name: string, status: string, conclusion: string | null, text = "") => ({
    action: status === "completed" ? "completed" : "in_progress",
    repository: { id: 43, full_name: repo },
    check_run: {
      name,
      head_sha: sha,
      status,
      conclusion,
      html_url: `https://github.com/${repo}/actions`,
      check_suite: { head_branch: `verify/${sha}` },
      output: { title: "", summary: "", text },
    },
  });

  it("isVerifyBranch は verify/<sha> だけ", () => {
    expect(isVerifyBranch(`verify/${sha}`)).toBe(true);
    expect(isVerifyBranch("main")).toBe(false);
    expect(isVerifyBranch("verify/xyz")).toBe(false);
  });

  it("verifyStatusOf は集約 job の成功でだけ passed にする", () => {
    const job = (name: string, conclusion: string | null) => ({
      name,
      status: "completed",
      conclusion,
      title: "",
      summary: "",
      text: "",
      url: "",
    });
    expect(verifyStatusOf([job("typecheck", "success")]).status).toBe("pending");
    expect(verifyStatusOf([job("typecheck", "success"), job("verify", "success")]).status).toBe(
      "passed",
    );
    const failed = verifyStatusOf([{ ...job("test", "failure"), text: "a\nb\n1 failed" }]);
    expect(failed).toEqual({ status: "failed", stage: "test", tail: "a\nb\n1 failed" });
    // check_suite だけの記録でも決まる
    expect(verifyStatusOf([], { suiteConclusion: "success" }).status).toBe("passed");
    expect(
      verifyStatusOf([], { suiteConclusion: "failure", repo: "sample-team/x", sha: "abc" }),
    ).toEqual({
      status: "failed",
      stage: "",
      tail: "https://github.com/sample-team/x/commit/abc/checks で段を見る",
    });
  });

  it("check_run を sha で記録し、読み口が段と末尾を返す", async () => {
    // demo のプロジェクトは途中のテストで archive されるため、この repo 用に作る
    await req("/v1/projects/verifyci", {
      method: "PUT",
      body: JSON.stringify(projectBody("VerifyCI", repo)),
    });
    await webhook("check_run", checkRun("typecheck", "completed", "success"));
    let res = await req(`/v1/ci/verify?repo=${repo}&sha=${sha}`);
    expect((res.body as { status: string }).status).toBe("pending");

    await webhook("check_run", checkRun("test", "completed", "failure", "行1\n行2\n3 failed"));
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${sha}`);
    const body = res.body as { status: string; stage: string; tail: string };
    expect(body.status).toBe("failed");
    expect(body.stage).toBe("test");
    expect(body.tail).toContain("3 failed");
  });

  it("check_run が来ず check_suite だけでも passed と failed を記録する", async () => {
    const suite = (shaX: string, branch: string, conclusion: string) => ({
      action: "completed",
      repository: { id: 43, full_name: repo },
      check_suite: {
        head_sha: shaX,
        head_branch: branch,
        status: "completed",
        conclusion,
        app: { slug: "github-actions" },
        pull_requests: [],
      },
    });
    const shaOk = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    await webhook("check_suite", suite(shaOk, `verify/${shaOk}`, "success"));
    let res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaOk}`);
    expect((res.body as { status: string }).status).toBe("passed");

    const shaNg = "cccccccccccccccccccccccccccccccccccccccc";
    await webhook("check_suite", suite(shaNg, `verify/${shaNg}`, "failure"));
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaNg}`);
    const body = res.body as { status: string; stage: string; tail: string };
    expect(body.status).toBe("failed");
    expect(body.stage).toBe("");
    expect(body.tail).toBe(`https://github.com/${repo}/commit/${shaNg}/checks で段を見る`);

    // 対象外のブランチの check_suite は書かない
    const shaMain = "dddddddddddddddddddddddddddddddddddddddd";
    await webhook("check_suite", suite(shaMain, "main", "success"));
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaMain}`);
    expect((res.body as { status: string }).status).toBe("unknown");

    // GitHub Actions 以外の app の suite も書かない
    const shaOther = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const other = suite(shaOther, `verify/${shaOther}`, "success");
    (other.check_suite.app as { slug: string }).slug = "some-other-app";
    await webhook("check_suite", other);
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaOther}`);
    expect((res.body as { status: string }).status).toBe("unknown");
  });

  // suite の check run 一覧の読み取りを差し替える。runs が "error" なら一覧は 500 を返す
  const stubSuiteRuns = (runs: unknown[] | "error", conclusion: string) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/access_tokens")) {
          return new Response(JSON.stringify({ token: "installation-token" }), { status: 200 });
        }
        if (url.includes("/check-runs")) {
          if (runs === "error") return new Response("error", { status: 500 });
          return new Response(JSON.stringify({ check_runs: runs }), { status: 200 });
        }
        if (url.includes("/check-suites")) {
          return new Response(
            JSON.stringify({
              check_suites: [{ status: "completed", conclusion, latest_check_runs_count: 6 }],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );
  };
  const suiteWithId = (shaX: string, conclusion: string) => ({
    action: "completed",
    repository: { id: 43, full_name: repo },
    installation: { id: 99 },
    check_suite: {
      id: 777,
      head_sha: shaX,
      head_branch: `verify/${shaX}`,
      status: "completed",
      conclusion,
      app: { slug: "github-actions" },
      pull_requests: [],
    },
  });
  const runOf = (name: string, conclusion: string) => ({
    name,
    status: "completed",
    conclusion,
    html_url: `https://github.com/${repo}/actions/runs/1/job/${name}`,
    output: { title: null, summary: null, text: null },
  });
  const allRuns = (testConclusion = "success", verifyConclusion = "success") =>
    ["typecheck", "lint", "test", "check-generated", "check-private", "verify"].map((name) =>
      runOf(
        name,
        name === "test" ? testConclusion : name === "verify" ? verifyConclusion : "success",
      ),
    );

  it("成功の check_suite で段の一覧を読み、jobs が6件返る", async () => {
    const shaX = "1111111111111111111111111111111111111111";
    stubSuiteRuns(allRuns(), "success");
    try {
      await webhook("check_suite", suiteWithId(shaX, "success"));
    } finally {
      vi.unstubAllGlobals();
    }
    const res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaX}`);
    const body = res.body as {
      status: string;
      jobs: { name: string; conclusion: string; url: string }[];
    };
    expect(body.status).toBe("passed");
    expect(body.jobs.map((j) => j.name)).toEqual([
      "typecheck",
      "lint",
      "test",
      "check-generated",
      "check-private",
      "verify",
    ]);
    expect(body.jobs.every((j) => j.conclusion === "success")).toBe(true);
    expect(body.jobs[5]?.url).toBe(`https://github.com/${repo}/actions/runs/1/job/verify`);
  });

  it("失敗の check_suite で output が null なら stage と job の URL が返る", async () => {
    const shaX = "2222222222222222222222222222222222222222";
    stubSuiteRuns(allRuns("failure", "skipped"), "failure");
    try {
      await webhook("check_suite", suiteWithId(shaX, "failure"));
    } finally {
      vi.unstubAllGlobals();
    }
    const res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaX}`);
    const body = res.body as { status: string; stage: string; tail: string; jobs: unknown[] };
    expect(body.status).toBe("failed");
    expect(body.stage).toBe("test");
    expect(body.tail).toBe(`https://github.com/${repo}/actions/runs/1/job/test`);
    expect(body.jobs).toHaveLength(6);
  });

  it("段の一覧が読めなくても suite だけで passed と failed になる", async () => {
    const shaOk = "3333333333333333333333333333333333333333";
    stubSuiteRuns("error", "success");
    try {
      await webhook("check_suite", suiteWithId(shaOk, "success"));
    } finally {
      vi.unstubAllGlobals();
    }
    let res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaOk}`);
    expect((res.body as { status: string; jobs: unknown[] }).status).toBe("passed");
    expect((res.body as { jobs: unknown[] }).jobs).toEqual([]);

    const shaNg = "4444444444444444444444444444444444444444";
    stubSuiteRuns("error", "failure");
    try {
      await webhook("check_suite", suiteWithId(shaNg, "failure"));
    } finally {
      vi.unstubAllGlobals();
    }
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaNg}`);
    const ng = res.body as { status: string; stage: string; tail: string };
    expect(ng.status).toBe("failed");
    expect(ng.stage).toBe("");
    expect(ng.tail).toBe(`https://github.com/${repo}/commit/${shaNg}/checks で段を見る`);

    // App が未設定でも全体の結果は記録される
    const shaNoApp = "5555555555555555555555555555555555555555";
    const appId = env.GITHUB_APP_ID;
    env.GITHUB_APP_ID = undefined;
    try {
      await webhook("check_suite", suiteWithId(shaNoApp, "success"));
    } finally {
      env.GITHUB_APP_ID = appId;
    }
    res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaNoApp}`);
    expect((res.body as { status: string }).status).toBe("passed");
    expect((res.body as { jobs: unknown[] }).jobs).toEqual([]);
  });

  it("段の一覧が空で返っても既存の jobs は消えない", async () => {
    const shaX = "6666666666666666666666666666666666666666";
    stubSuiteRuns(allRuns(), "success");
    try {
      await webhook("check_suite", suiteWithId(shaX, "success"));
    } finally {
      vi.unstubAllGlobals();
    }
    stubSuiteRuns([], "success");
    try {
      await webhook("check_suite", suiteWithId(shaX, "success"));
    } finally {
      vi.unstubAllGlobals();
    }
    const res = await req(`/v1/ci/verify?repo=${repo}&sha=${shaX}`);
    const body = res.body as { status: string; jobs: unknown[] };
    expect(body.status).toBe("passed");
    expect(body.jobs).toHaveLength(6);
  });

  it("記録が無ければ unknown、verify 以外のブランチは記録しない", async () => {
    const other = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const res = await req(`/v1/ci/verify?repo=${repo}&sha=${other}`);
    expect((res.body as { status: string }).status).toBe("unknown");

    const payload = checkRun("verify", "completed", "success");
    (payload.check_run.check_suite as { head_branch: string }).head_branch = "main";
    payload.check_run.head_sha = other;
    await webhook("check_run", payload);
    const after = await req(`/v1/ci/verify?repo=${repo}&sha=${other}`);
    expect((after.body as { status: string }).status).toBe("unknown");
  });
});
