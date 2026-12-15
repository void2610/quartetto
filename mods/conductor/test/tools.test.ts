import { describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { HubRequestError, hubRequest } from "../src/hub-client.js";
import { HUB_TOOLS, hubToolSpecs, runHubTool, toToolResult } from "../src/tools.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function fakeFetch(
  impl: (
    url: string,
    init?: { headers?: Record<string, string>; method?: string; body?: string },
  ) => Promise<unknown>,
): HubFetch {
  return impl as unknown as HubFetch;
}

describe("hub-client (7.4)", () => {
  it("GET はクエリを付け、JSON を返す", async () => {
    let seenUrl = "";
    const fetch = fakeFetch(async (url: string) => {
      seenUrl = url;
      return jsonResponse(200, { items: [] });
    });
    const out = await hubRequest(fetch, "https://hub.example", "GET", "/v1/tasks", {
      query: { status: "open", q: undefined },
    });
    expect(out).toEqual({ items: [] });
    expect(seenUrl).toBe("https://hub.example/v1/tasks?status=open");
  });

  it("Hub のエラーは code つきで投げる (TL-01)", async () => {
    const fetch = fakeFetch(async () =>
      jsonResponse(409, { error: { code: "capacity_exceeded", message: "full" } }),
    );
    await expect(
      hubRequest(fetch, "https://hub.example", "POST", "/v1/leases", { body: {} }),
    ).rejects.toMatchObject({
      code: "capacity_exceeded",
    });
  });

  it("検査の失敗は項目と理由をメッセージに含める", async () => {
    const fetch = fakeFetch(async () =>
      jsonResponse(400, {
        error: {
          code: "validation_failed",
          message: "request body failed validation",
          details: { issues: [{ path: ["content"], message: "120字までの1行で書く" }] },
        },
      }),
    );
    await expect(
      hubRequest(fetch, "https://hub.example", "POST", "/v1/memories", { body: {} }),
    ).rejects.toMatchObject({
      message: "request body failed validation (content: 120字までの1行で書く)",
    });
  });

  it("接続できないときは hub_unreachable", async () => {
    const fetch = fakeFetch(async () => {
      throw new Error("network down");
    });
    await expect(
      hubRequest(fetch, "https://hub.example", "GET", "/v1/summary"),
    ).rejects.toMatchObject({
      code: "hub_unreachable",
    });
    expect(toToolResult(new HubRequestError(0, "hub_unreachable", "x"))).toEqual({
      error: { code: "hub_unreachable", message: "x" },
    });
  });
});

describe("qt_journal_put の食い違い", () => {
  it("base_updated_at を本文に載せ、409 の今の内容を details で Conductor に返す", async () => {
    let seenBody = "";
    const current = { summary: "先に書いた分", refs: ["a"], updated_at: "2026-12-05T01:00:00Z" };
    const fetch = fakeFetch(async (_url: string, init?: { body?: string }) => {
      seenBody = init?.body ?? "";
      return jsonResponse(409, {
        error: { code: "stale_base", message: "食い違い", details: current },
      });
    });
    const out = await runHubTool(fetch, "https://hub.example", "qt_journal_put", {
      date: "2026-12-05",
      summary: "新しい分",
      base_updated_at: "2026-12-05T00:00:00Z",
    });
    expect(JSON.parse(seenBody)).toEqual({
      summary: "新しい分",
      base_updated_at: "2026-12-05T00:00:00Z",
    });
    expect(out).toEqual({ error: { code: "stale_base", message: "食い違い", details: current } });
  });
});

describe("Hub ツールの定義と実行 (7.4)", () => {
  it("全ツールの定義が登録用に返る", () => {
    const defs = hubToolSpecs();
    expect(defs.length).toBe(HUB_TOOLS.length);
    expect(defs.map((d) => d.name)).toContain("qt_agent_put");
    expect(defs.map((d) => d.name)).toContain("qt_host_put");
    expect(defs.map((d) => d.name)).toContain("qt_provider_put");
    expect(defs.map((d) => d.name)).not.toContain("qt_" + "executor_put");
    expect(defs.every((d) => d.inputSchema !== undefined)).toBe(true);
  });

  it("qt_task_create は POST に Idempotency-Key を付ける (TL-02)", async () => {
    let seenHeaders: Record<string, string> = {};
    const fetch = fakeFetch(async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenHeaders = init?.headers ?? {};
      return jsonResponse(201, { id: "tsk_0123456789abcdef" });
    });
    const out = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_task_create",
      { title: "x" },
      "tu_1",
    );
    expect(out).toEqual({ id: "tsk_0123456789abcdef" });
    expect(seenHeaders["Idempotency-Key"]).toBe("tu_1");
  });

  it("qt_agenda_add は options を Hub へそのまま送る (CN-07)", async () => {
    let seenBody = "";
    const fetch = fakeFetch(async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenBody = (init as unknown as { body?: string })?.body ?? "";
      return jsonResponse(201, { id: "agd_0123456789abcdef", options: ["A", "B"] });
    });
    const out = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_agenda_add",
      { kind: "question_to_human", content: "どちら", options: ["A", "B"] },
      "tu_2",
    );
    expect(out).toEqual({ id: "agd_0123456789abcdef", options: ["A", "B"] });
    expect(JSON.parse(seenBody).options).toEqual(["A", "B"]);
  });

  it("qt_event_add の type question_to_human は断り、qt_agenda_add へ案内する", async () => {
    const calls: string[] = [];
    const fetch = fakeFetch(async (url: string) => {
      calls.push(url);
      return jsonResponse(201, { id: "evt_0123456789abcdef" });
    });
    const refused = await runHubTool(fetch, "https://hub.example", "qt_event_add", {
      type: "question_to_human",
      payload: { content: "どちら" },
    });
    expect(refused).toMatchObject({ error: { code: "validation_failed" } });
    expect(JSON.stringify(refused)).toContain("qt_agenda_add の kind question_to_human");
    expect(calls).toEqual([]);

    const passed = await runHubTool(fetch, "https://hub.example", "qt_event_add", {
      type: "hub.deployed",
    });
    expect(passed).toEqual({ id: "evt_0123456789abcdef" });
    expect(calls).toEqual(["https://hub.example/v1/events"]);
  });

  it("Conductor の作業はエージェント conductor の lease で始め、済みかどうかで外す", async () => {
    const seen: { url: string; method: string; body: Record<string, unknown> }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      seen.push({ url, method, body: init?.body ? JSON.parse(init.body) : {} });
      if (method === "GET" && url.includes("/v1/leases/"))
        return jsonResponse(200, { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef" });
      if (method === "GET")
        return jsonResponse(200, {
          id: "tsk_0123456789abcdef",
          project_id: "quartetto",
          artifacts: [{ kind: "doc", ref: "https://example.com/report" }],
        });
      return jsonResponse(200, { id: "lse_0123456789abcdef" });
    });
    await runHubTool(
      fetch,
      "https://hub.example",
      "qt_work_begin",
      { task_id: "tsk_0123456789abcdef" },
      "tu_w",
    );
    expect(seen[1]).toMatchObject({
      method: "POST",
      body: {
        project_id: "quartetto",
        task_id: "tsk_0123456789abcdef",
        agent_id: "conductor",
        requires: [],
      },
    });
    await runHubTool(
      fetch,
      "https://hub.example",
      "qt_work_end",
      { lease_id: "lse_0123456789abcdef", finished: true },
      "tu_w2",
    );
    const release = seen.find((x) => x.url.includes("/release"));
    expect(release).toMatchObject({ body: { reason: "closed" } });
    expect(release?.url).toContain("/v1/leases/lse_0123456789abcdef/release");
  });

  it("qt_work_end は成果物の URL の無いタスクでは断り、deliverables を渡せば登録して外せる", async () => {
    const seen: { url: string; method: string; body: Record<string, unknown> }[] = [];
    let taskArtifacts: { kind: string; ref: string }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      seen.push({ url, method, body: init?.body ? JSON.parse(init.body) : {} });
      if (method === "GET" && url.includes("/v1/leases/"))
        return jsonResponse(200, { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef" });
      if (method === "GET")
        return jsonResponse(200, { id: "tsk_0123456789abcdef", artifacts: taskArtifacts });
      return jsonResponse(200, { ok: true });
    });
    const denied = (await runHubTool(
      fetch,
      "https://hub.example",
      "qt_work_end",
      { lease_id: "lse_0123456789abcdef", finished: true },
      "tu_e1",
    )) as { error?: { code: string; message: string } };
    expect(denied.error?.code).toBe("validation_failed");
    expect(denied.error?.message).toContain("成果物の URL");
    expect(seen.some((x) => x.url.includes("/release"))).toBe(false);

    const ok = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_work_end",
      {
        lease_id: "lse_0123456789abcdef",
        finished: true,
        deliverables: [{ kind: "commit", ref: "https://github.com/o/r/commit/abc123" }],
      },
      "tu_e2",
    );
    expect(ok).toEqual({ ok: true });
    const put = seen.find((x) => x.method === "PUT" && x.url.includes("/v1/artifacts"));
    expect(put?.body).toEqual({
      kind: "commit",
      ref: "https://github.com/o/r/commit/abc123",
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
    });
    expect(seen.some((x) => x.url.includes("/release"))).toBe(true);
    taskArtifacts = [{ kind: "doc", ref: "https://example.com/report" }];
  });

  it("qt_work_end は人の手の作業を human_done の deliverables で閉じられる", async () => {
    const seen: { url: string; method: string; body: Record<string, unknown> }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      seen.push({ url, method, body: init?.body ? JSON.parse(init.body) : {} });
      if (method === "GET" && url.includes("/v1/leases/"))
        return jsonResponse(200, { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef" });
      if (method === "GET") return jsonResponse(200, { id: "tsk_0123456789abcdef", artifacts: [] });
      return jsonResponse(200, { ok: true });
    });
    const ok = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_work_end",
      {
        lease_id: "lse_0123456789abcdef",
        finished: true,
        deliverables: [{ kind: "human_done", ref: "evt_42" }],
      },
      "tu_e3",
    );
    expect(ok).toEqual({ ok: true });
    const put = seen.find((x) => x.method === "PUT" && x.url.includes("/v1/artifacts"));
    expect(put?.body).toEqual({
      kind: "human_done",
      ref: "evt_42",
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
    });
    expect(seen.some((x) => x.url.includes("/release"))).toBe(true);
  });

  it("waiting_on を human にするのに human_action が無い・マージ待ちだけなら Hub を呼ばずに止める", async () => {
    let called = 0;
    const fetch = fakeFetch(async () => {
      called++;
      return jsonResponse(200, { id: "tsk_0123456789abcdef" });
    });
    const run = (name: string, input: Record<string, unknown>) =>
      runHubTool(fetch, "https://hub.example", name, input, "tu_h") as Promise<{
        error?: { code: string; message: string };
      }>;
    const noAction = await run("qt_task_update", {
      id: "tsk_0123456789abcdef",
      data: { waiting_on: "human", summary: "PlayMode の失敗を直す" },
    });
    expect(noAction.error?.code).toBe("validation_failed");
    expect(noAction.error?.message).toContain("human_action");
    const mergeOnly = await run("qt_task_create", {
      title: "x",
      data: { waiting_on: "human", summary: "s", human_action: "PR #377 をマージしてください" },
    });
    expect(mergeOnly.error?.code).toBe("validation_failed");
    expect(called).toBe(0);
    const ok = await run("qt_task_update", {
      id: "tsk_0123456789abcdef",
      data: {
        waiting_on: "human",
        summary: "s",
        human_action: "実機で音が出るか聞いてください",
        why_human: "実機の音は人が耳で聞くしかない",
        human_where: "browser",
      },
    });
    expect(ok.error).toBeUndefined();
    expect(called).toBe(2);
  });

  it("qt_task_update は data を今の data に重ね、null のキーを消して PATCH する", async () => {
    const seen: { method?: string; body?: unknown }[] = [];
    const fetch = fakeFetch(async (_url: string, init?: { method?: string; body?: string }) => {
      seen.push({ method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (!init?.method || init.method === "GET")
        return jsonResponse(200, {
          id: "tsk_0123456789abcdef",
          data: { issue: 198, answers: { a: "x" }, waiting_on: "condition", condition: "c" },
        });
      return jsonResponse(200, { id: "tsk_0123456789abcdef" });
    });
    await runHubTool(fetch, "https://hub.example", "qt_task_update", {
      id: "tsk_0123456789abcdef",
      data: { waiting_on: "hold", condition: null },
    });
    expect(seen.at(-1)).toEqual({
      method: "PATCH",
      body: { data: { issue: 198, answers: { a: "x" }, waiting_on: "hold" } },
    });
  });

  it("入力が壊れていれば Hub を呼ばずに validation_failed", async () => {
    let called = false;
    const fetch = fakeFetch(async () => {
      called = true;
      return jsonResponse(200, {});
    });
    const out = (await runHubTool(fetch, "https://hub.example", "qt_task_create", {})) as {
      error: { code: string };
    };
    expect(out.error.code).toBe("validation_failed");
    expect(called).toBe(false);
  });
});

describe("qt_artifact_list (conductor-memory)", () => {
  it("ツール一覧に含まれ、GET /v1/artifacts を kind で絞って呼ぶ", async () => {
    const { hubToolSpecs, runHubTool } = await import("../src/tools.js");
    expect(hubToolSpecs().map((s) => s.name)).toContain("qt_artifact_list");
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, headers: {}, text: JSON.stringify({ items: [] }) };
    }) as never;
    await runHubTool(fetch, "https://hub.example", "qt_artifact_list", { kind: "doc" });
    expect(urls[0]).toContain("/v1/artifacts");
    expect(urls[0]).toContain("kind=doc");
  });
});

describe("qt_lease_list", () => {
  async function urlFor(input: Record<string, unknown>): Promise<string> {
    const { runHubTool } = await import("../src/tools.js");
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, headers: {}, text: JSON.stringify({ items: [] }) };
    }) as never;
    await runHubTool(fetch, "https://hub.example", "qt_lease_list", input);
    return urls[0] ?? "";
  }

  it("status もタスクも名指ししないときは active だけを取る", async () => {
    expect(await urlFor({})).toContain("status=active");
    expect(await urlFor({ project_id: "nix-config" })).toContain("status=active");
  });

  it("タスクを名指ししたときと status: all のときは閉じたものも取る", async () => {
    expect(await urlFor({ task_id: "tsk_1" })).not.toContain("status=");
    expect(await urlFor({ status: "all" })).not.toContain("status=");
    expect(await urlFor({ status: "released" })).toContain("status=released");
  });
});

describe("qt_dreaming_run", () => {
  it("登録され、POST /v1/dreaming/run を叩いて提案の ref と件数を返す", async () => {
    expect(hubToolSpecs().map((t) => t.name)).toContain("qt_dreaming_run");
    const seen: { url: string; method?: string }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      seen.push({ url, method: init?.method });
      return jsonResponse(200, {
        ref: "dreaming:2026-12-05T14:30",
        proposals: 3,
        merged: 1,
        already: false,
      });
    });
    const out = await runHubTool(fetch, "https://hub.example", "qt_dreaming_run", {}, "toolu_1");
    expect(seen).toEqual([{ url: "https://hub.example/v1/dreaming/run", method: "POST" }]);
    expect(out).toEqual({
      ref: "dreaming:2026-12-05T14:30",
      proposals: 3,
      merged: 1,
      already: false,
    });
  });
});

describe("症状を写す道具 (docs/design/task-state.md 2.2)", () => {
  const TASK = "tsk_0123456789abcdef";
  const MSG = "con_0123456789abcdef";

  function recordingFetch(): { fetch: HubFetch; calls: { url: string; body: unknown }[] } {
    const calls: { url: string; body: unknown }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.includes("/symptoms")) return jsonResponse(201, { id: "sym_0123456789abcdef" });
      return jsonResponse(201, { id: "cor_0123456789abcdef" });
    });
    return { fetch, calls };
  }

  it("qt_console_reply に symptom_task_id を渡すと、返事の前に発言をそのタスクの症状に写す", async () => {
    const { fetch, calls } = recordingFetch();
    const out = (await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "見ます",
      in_reply_to: MSG,
      symptom_task_id: TASK,
      symptom_scene: "ADS の傾け",
    })) as { symptom?: { id: string } };
    expect(calls.map((c) => c.url)).toEqual([
      `https://hub.example/v1/tasks/${TASK}/symptoms`,
      "https://hub.example/v1/conductor/session/output",
    ]);
    expect(calls[0]?.body).toEqual({ message_id: MSG, scene: "ADS の傾け" });
    expect(calls[1]?.body).not.toHaveProperty("symptom_task_id");
    expect(calls[1]?.body).not.toHaveProperty("symptom_scene");
    expect(out.symptom?.id).toBe("sym_0123456789abcdef");
  });

  it("in_reply_to の無い symptom_task_id は、返事も症状も出さずに断る", async () => {
    const { fetch, calls } = recordingFetch();
    const out = await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "見ます",
      symptom_task_id: TASK,
    });
    expect(out).toMatchObject({ error: { code: "validation_failed" } });
    expect(calls).toEqual([]);
  });

  it("qt_task_symptom_add と qt_task_symptom_drop はタスクの口へ送る", async () => {
    const { fetch, calls } = recordingFetch();
    await runHubTool(fetch, "https://hub.example", "qt_task_symptom_add", {
      task_id: TASK,
      words: "レンズの向こうが見える",
      source: "https://muse.ai/thread/x",
    });
    await runHubTool(fetch, "https://hub.example", "qt_task_symptom_drop", {
      task_id: TASK,
      symptom_id: "sym_0123456789abcdef",
      reason: "写し違い",
    });
    expect(calls).toEqual([
      {
        url: `https://hub.example/v1/tasks/${TASK}/symptoms`,
        body: { words: "レンズの向こうが見える", source: "https://muse.ai/thread/x" },
      },
      {
        url: `https://hub.example/v1/tasks/${TASK}/symptoms/sym_0123456789abcdef/drop`,
        body: { reason: "写し違い" },
      },
    ]);
  });
});

describe("qt_artifact_upsert の面判定", () => {
  it("quartetto のコミットは面の判定を付けて登録する", async () => {
    const sha = "a".repeat(40);
    const seen: { method: string; body: Record<string, unknown> }[] = [];
    const fetch = fakeFetch(async (url, init) => {
      seen.push({
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(init.body) : {},
      });
      // 本番の記録はまだ無い。祖先判定の対象が無いので satisfied は付かない
      if (String(url).endsWith("/v1/deploys")) {
        return jsonResponse(200, { deployed: {}, waiting: [] });
      }
      return jsonResponse(200, { ok: true });
    });
    const processRun = (async (argv: readonly string[]) => {
      if (argv.includes("rev-parse")) return { exitCode: 0, stdout: `${sha}\n`, stderr: "" };
      if (argv.includes("diff-tree"))
        return { exitCode: 0, stdout: "apps/hub/src/app.ts\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never;
    await runHubTool(
      fetch,
      "https://hub.example",
      "qt_artifact_upsert",
      {
        kind: "commit",
        ref: `https://github.com/sample-team/quartetto/commit/${sha}`,
        task_id: "tsk_0123456789abcdef",
      },
      "tu_deploy",
      processRun,
      () => "/repo",
    );
    expect(seen).toEqual([
      // 登録の前に本番のデプロイの記録を引いて、祖先かどうかを判定する
      { method: "GET", body: {} },
      {
        method: "PUT",
        body: {
          kind: "commit",
          ref: `https://github.com/sample-team/quartetto/commit/${sha}`,
          task_id: "tsk_0123456789abcdef",
          data: { deploy: { sha, surfaces: ["hub"] } },
        },
      },
    ]);
  });
});
