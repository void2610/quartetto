// hub-client の curl 運び手 (FIX-13, CM-02) の単体試験。
// $.http.fetch ではなく $.process.run(["curl", ...]) で運び、本文と状態コードを分けて読む。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFetch, ProcessRun } from "../src/caps.js";
import {
  HubRequestError,
  clearHubConfigCache,
  createCurlHubFetch,
  hubGet,
  hubPut,
  hubRequest,
} from "../src/hub-client.js";

type RunResult = Awaited<ReturnType<ProcessRun>>;

function fakeRun(partial: Partial<RunResult>): { run: ProcessRun; calls: string[][] } {
  const result: RunResult = {
    exitCode: 0,
    stdout: "",
    stderr: "",
    isStdoutTruncated: false,
    isStderrTruncated: false,
    ...partial,
  };
  const calls: string[][] = [];
  const run = (async (argv: string[]) => {
    calls.push(argv);
    return result;
  }) as unknown as ProcessRun;
  return { run, calls };
}

describe("大きい本文は引数に載せない (E2BIG)", () => {
  it("大きい本文は -K - の標準入力で渡し、トークンもそこに置く", async () => {
    const inits: { stdin?: string }[] = [];
    const calls: string[][] = [];
    const run = (async (argv: string[], init?: { stdin?: string }) => {
      calls.push(argv);
      inits.push(init ?? {});
      return { exitCode: 0, stdout: "{}\n200", stderr: "" };
    }) as unknown as ProcessRun;
    const fetch = createCurlHubFetch(run, async () => "tok");
    const body = JSON.stringify({ data: 'a"b\\'.repeat(200_000) });
    const res = await fetch("https://hub.example/x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(res.ok).toBe(true);
    const argv = calls[0] ?? [];
    expect(argv.some((a) => a.length > 10_000)).toBe(false);
    expect(argv).not.toContain("--data-binary");
    expect(argv.join(" ")).toContain("-K -");
    const stdin = inits[0]?.stdin ?? "";
    expect(stdin).toContain('header = "Authorization: Bearer tok"');
    expect(stdin).toContain("data-binary = ");
    expect(stdin.length).toBeGreaterThan(body.length);
  });
});

describe("createCurlHubFetch (FIX-13)", () => {
  it("curl に -sS と --max-time と -w を付け、本文と状態コードを分けて返す", async () => {
    const { run, calls } = fakeRun({ exitCode: 0, stdout: '{"ok":true}\n200', stderr: "" });
    const fetch = createCurlHubFetch(run);
    const res = await fetch("https://hub.example/v1/summary", { method: "GET", headers: {} });
    expect(res).toEqual({ status: 200, ok: true, text: '{"ok":true}' });
    const argv = calls[0] ?? [];
    expect(argv[0]).toBe("curl");
    expect(argv).toContain("-sS");
    expect(argv).toContain("--max-time");
    expect(argv).toContain("\n%{http_code}");
    expect(argv).toContain("GET");
    expect(argv[argv.length - 1]).toBe("https://hub.example/v1/summary");
  });

  it("POST ではヘッダーと本体を --data-binary で渡す", async () => {
    const { run, calls } = fakeRun({ exitCode: 0, stdout: "{}\n201", stderr: "" });
    const fetch = createCurlHubFetch(run);
    await fetch("https://hub.example/v1/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "tu_1" },
      body: '{"title":"x"}',
    });
    const argv = calls[0] ?? [];
    expect(argv).toContain("Content-Type: application/json");
    expect(argv).toContain("Idempotency-Key: tu_1");
    const at = argv.indexOf("--data-binary");
    expect(argv[at + 1]).toBe('{"title":"x"}');
  });

  it("待ち受けでは --max-time を延ばし、timeoutMs を $.process.run に渡す (CN-12, CM-02)", async () => {
    const inits: unknown[] = [];
    const run = (async (argv: string[], init?: unknown) => {
      inits.push(init);
      return {
        exitCode: 0,
        stdout: '{"items":[]}\n200',
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      };
    }) as unknown as ProcessRun;
    const fetch = createCurlHubFetch(run);
    const out = await hubRequest(fetch, "https://hub.example", "GET", "/v1/console/messages/wait", {
      query: { timeout_s: "55" },
      maxTimeSeconds: 65,
      timeoutMs: 75_000,
    });
    expect(out).toEqual({ items: [] });
    expect(inits).toEqual([{ timeoutMs: 75_000 }]);
    const { run: run2, calls } = fakeRun({ exitCode: 0, stdout: "{}\n200", stderr: "" });
    const fetch2 = createCurlHubFetch(run2);
    await fetch2("https://hub.example/v1/console/messages/wait?timeout_s=55", {
      method: "GET",
      headers: {},
      maxTimeSeconds: 65,
      timeoutMs: 75_000,
    });
    const argv = calls[0] ?? [];
    expect(argv[argv.indexOf("--max-time") + 1]).toBe("65");
  });

  it("curl の失敗は例外にし、hubRequest では hub_unreachable になる (TL-01)", async () => {
    const { run } = fakeRun({ exitCode: 7, stdout: "", stderr: "could not connect" });
    const fetch = createCurlHubFetch(run);
    await expect(
      hubRequest(fetch, "https://hub.example", "GET", "/v1/summary"),
    ).rejects.toMatchObject({ code: "hub_unreachable", status: 0 });
  });

  it("エラー応答は HubRequestError に Hub の code を載せる", async () => {
    const { run } = fakeRun({
      exitCode: 0,
      stdout: '{"error":{"code":"not_found","message":"ありません"}}\n404',
      stderr: "",
    });
    const fetch = createCurlHubFetch(run);
    const err = await hubRequest(fetch, "https://hub.example", "GET", "/v1/tasks/x").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HubRequestError);
    expect((err as HubRequestError).code).toBe("not_found");
    expect((err as HubRequestError).status).toBe(404);
  });
});

describe("設定の口の期限付きキャッシュ", () => {
  const HUB = "https://hub.example";
  const T0 = Date.parse("2026-12-12T00:00:00.000Z");

  /** 口ごとに呼んだ回数を数え、応答にその回数を載せる偽 Hub */
  function countingFetch(): { fetch: HubFetch; counts: Map<string, number> } {
    const counts = new Map<string, number>();
    const fetch = (async (url: string, init: { method: string }) => {
      const path = new URL(url).pathname;
      const key = `${init.method} ${path}`;
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { status: 200, ok: true, text: JSON.stringify({ path, n }) };
    }) as HubFetch;
    return { fetch, counts };
  }

  beforeEach(() => {
    clearHubConfigCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
    clearHubConfigCache();
  });

  it("5分の口は期限の内は Hub を呼ばず、期限で取り直す", async () => {
    const { fetch, counts } = countingFetch();
    for (const path of [
      "/v1/projects/quartetto",
      "/v1/agents/muse",
      "/v1/executors/muse",
      "/v1/executors",
    ]) {
      expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 1 });
      vi.setSystemTime(Date.now() + 5 * 60_000 - 1_000);
      expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 1 });
      expect(counts.get(`GET ${path}`)).toBe(1);
      vi.setSystemTime(Date.now() + 1_000);
      expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 2 });
      expect(counts.get(`GET ${path}`)).toBe(2);
    }
  });

  it("台の口 (/v1/hosts/:id) は60秒で取り直す", async () => {
    const { fetch, counts } = countingFetch();
    const path = "/v1/hosts/host-a";
    expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 1 });
    vi.setSystemTime(T0 + 59_000);
    expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 1 });
    vi.setSystemTime(T0 + 60_000);
    expect(await hubGet(fetch, HUB, path)).toEqual({ path, n: 2 });
    expect(counts.get(`GET ${path}`)).toBe(2);
  });

  it("表に無い口 (作業の状態・一覧) はキャッシュしない", async () => {
    const { fetch, counts } = countingFetch();
    for (const path of [
      "/v1/tasks/tsk_1",
      "/v1/leases/lse_1",
      "/v1/console/messages",
      "/v1/projects",
      "/v1/agents",
      "/v1/hosts",
      "/v1/pools",
    ]) {
      await hubGet(fetch, HUB, path);
      await hubGet(fetch, HUB, path);
      expect(counts.get(`GET ${path}`)).toBe(2);
    }
  });

  it("PUT の後はその口を期限の内でも取り直し、ほかの控えは残る", async () => {
    const { fetch, counts } = countingFetch();
    await hubGet(fetch, HUB, "/v1/projects/quartetto");
    await hubGet(fetch, HUB, "/v1/agents/muse");
    await hubGet(fetch, HUB, "/v1/executors/muse");
    await hubGet(fetch, HUB, "/v1/executors");

    // qt_project_put 相当
    await hubPut(fetch, HUB, "/v1/projects/quartetto", {});
    expect(await hubGet(fetch, HUB, "/v1/projects/quartetto")).toEqual({
      path: "/v1/projects/quartetto",
      n: 2,
    });
    expect(await hubGet(fetch, HUB, "/v1/agents/muse")).toEqual({
      path: "/v1/agents/muse",
      n: 1,
    });

    // qt_executor_put 相当。一覧の控えも捨てる
    await hubPut(fetch, HUB, "/v1/executors/muse", {});
    expect(await hubGet(fetch, HUB, "/v1/executors/muse")).toEqual({
      path: "/v1/executors/muse",
      n: 2,
    });
    expect(await hubGet(fetch, HUB, "/v1/executors")).toEqual({ path: "/v1/executors", n: 2 });

    // qt_pool_put 相当。表の口ではないので、ほかの控えは捨てない
    await hubPut(fetch, HUB, "/v1/pools/claude", {});
    expect(await hubGet(fetch, HUB, "/v1/agents/muse")).toEqual({
      path: "/v1/agents/muse",
      n: 1,
    });
    expect(counts.get("GET /v1/agents/muse")).toBe(1);
  });

  it("失敗した読みは控えず、次の読みで取り直す", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      return calls === 1
        ? { status: 500, ok: false, text: '{"error":{"code":"boom","message":"x"}}' }
        : { status: 200, ok: true, text: '{"id":"quartetto"}' };
    }) as HubFetch;
    await expect(hubGet(fetch, HUB, "/v1/projects/quartetto")).rejects.toBeInstanceOf(
      HubRequestError,
    );
    expect(await hubGet(fetch, HUB, "/v1/projects/quartetto")).toEqual({ id: "quartetto" });
    expect(calls).toBe(2);
  });

  it("PUT をまたいで返った読みは控えず、次の読みで取り直す", async () => {
    let getCalls = 0;
    const gate: { release: (() => void) | null } = { release: null };
    const fetch = (async (_url: string, init: { method: string }) => {
      if (init.method === "PUT") return { status: 200, ok: true, text: "{}" };
      getCalls += 1;
      if (getCalls === 1) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        return { status: 200, ok: true, text: '{"n":1}' };
      }
      return { status: 200, ok: true, text: '{"n":2}' };
    }) as HubFetch;
    const first = hubGet(fetch, HUB, "/v1/projects/quartetto");
    await hubPut(fetch, HUB, "/v1/projects/quartetto", {});
    gate.release?.();
    expect(await first).toEqual({ n: 1 });
    expect(await hubGet(fetch, HUB, "/v1/projects/quartetto")).toEqual({ n: 2 });
    expect(getCalls).toBe(2);
  });

  it("見張りを約26秒ごとに1時間回しても、表の4口への呼び出しは合わせて100回以下", async () => {
    const { fetch, counts } = countingFetch();
    const paths = [
      "/v1/projects/quartetto",
      "/v1/agents/muse",
      "/v1/executors/muse",
      "/v1/hosts/host-a",
    ];
    for (let t = 0; t < 3_600; t += 26) {
      vi.setSystemTime(T0 + t * 1_000);
      for (const path of paths) await hubGet(fetch, HUB, path);
    }
    const perPath = paths.map((path) => counts.get(`GET ${path}`) ?? 0);
    // 5分の3口は12回ずつ、60秒の台は47回 (26秒間隔では78秒ごとに取り直す)
    expect(perPath).toEqual([12, 12, 12, 47]);
    const total = perPath.reduce((sum, n) => sum + n, 0);
    expect(total).toBe(83);
    expect(total).toBeLessThanOrEqual(100);
  });
});
