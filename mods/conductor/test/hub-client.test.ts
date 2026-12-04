// hub-client の curl 運び手 (FIX-13, CM-02) の単体試験。
// $.http.fetch ではなく $.process.run(["curl", ...]) で運び、本文と状態コードを分けて読む。
import { describe, expect, it } from "vitest";
import type { ProcessRun } from "../src/caps.js";
import { HubRequestError, createCurlHubFetch, hubRequest } from "../src/hub-client.js";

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
