// FIX-32: ローカルの Conductor は QT_HUB_TOKEN_FILE のトークンを Authorization に付ける
import { describe, expect, it } from "vitest";
import type { ProcessRun } from "../src/caps.js";
import { createCurlHubFetch, hubRequest } from "../src/hub-client.js";
import { parseHubTokenText, readHubToken, resolveHubTokenFile } from "../src/hub-token.js";

type RunResult = Awaited<ReturnType<ProcessRun>>;
type RunInit = Parameters<ProcessRun>[1];

function recordingRun(stdout = "{}\n200"): {
  run: ProcessRun;
  calls: { argv: string[]; init: RunInit }[];
} {
  const calls: { argv: string[]; init: RunInit }[] = [];
  const run = (async (argv: string[], init?: RunInit) => {
    calls.push({ argv, init });
    const result: RunResult = {
      exitCode: 0,
      stdout,
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    };
    return result;
  }) as unknown as ProcessRun;
  return { run, calls };
}

describe("resolveHubTokenFile", () => {
  it("未設定・空・空白だけなら null (プロキシの注入に任せる)", () => {
    expect(resolveHubTokenFile(undefined)).toBeNull();
    expect(resolveHubTokenFile(null)).toBeNull();
    expect(resolveHubTokenFile("")).toBeNull();
    expect(resolveHubTokenFile(" \n")).toBeNull();
  });

  it("printenv の末尾の改行を除いたパスを返す", () => {
    expect(resolveHubTokenFile("/run/secrets/quartetto_relay_token_example\n")).toBe(
      "/run/secrets/quartetto_relay_token_example",
    );
  });
});

describe("parseHubTokenText", () => {
  it("前後の空白と末尾の改行を除く", () => {
    expect(parseHubTokenText("abc123\n")).toBe("abc123");
    expect(parseHubTokenText("  abc123  \r\n")).toBe("abc123");
  });

  it("空、または途中に空白・改行・制御文字・ASCII 以外があれば null", () => {
    expect(parseHubTokenText("")).toBeNull();
    expect(parseHubTokenText("\n\n")).toBeNull();
    expect(parseHubTokenText("abc 123")).toBeNull();
    expect(parseHubTokenText("abc\n123")).toBeNull();
    expect(parseHubTokenText("abc\u0000123")).toBeNull();
    expect(parseHubTokenText("トークン")).toBeNull();
  });
});

describe("readHubToken", () => {
  it("パスが無ければファイルを読まずに null", async () => {
    let reads = 0;
    const token = await readHubToken(null, async () => {
      reads += 1;
      return "x";
    });
    expect(token).toBeNull();
    expect(reads).toBe(0);
  });

  it("指定されたファイルを読んでトークンを返す", async () => {
    const paths: string[] = [];
    const token = await readHubToken("/run/secrets/t", async (path) => {
      paths.push(path);
      return "secret-token\n";
    });
    expect(token).toBe("secret-token");
    expect(paths).toEqual(["/run/secrets/t"]);
  });

  it("設定があるのに読めない・中身が無いときは、注入に任せず例外にする", async () => {
    await expect(
      readHubToken("/run/secrets/t", async () => {
        throw new Error("ENOENT");
      }),
    ).rejects.toThrow(/QT_HUB_TOKEN_FILE \(\/run\/secrets\/t\) を読めませんでした/);
    await expect(readHubToken("/run/secrets/t", async () => "\n")).rejects.toThrow(
      /有効なトークンがありません/,
    );
  });
});

describe("createCurlHubFetch のトークン (FIX-32)", () => {
  it("トークンがあれば -H @- を付け、Authorization を標準入力で渡す (引数には載せない)", async () => {
    const { run, calls } = recordingRun();
    const fetch = createCurlHubFetch(run, async () => "secret-token");
    await fetch("https://hub.example/v1/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"title":"x"}',
    });
    const { argv, init } = calls[0] ?? { argv: [], init: undefined };
    const at = argv.lastIndexOf("-H");
    expect(argv[at + 1]).toBe("@-");
    expect(argv.join(" ")).not.toContain("secret-token");
    expect(init?.stdin).toBe("Authorization: Bearer secret-token\n");
    expect(argv).toContain("Content-Type: application/json");
  });

  it("トークンが無ければ Authorization を付けず、標準入力も使わない (プロキシの注入に任せる)", async () => {
    const { run, calls } = recordingRun();
    const fetch = createCurlHubFetch(run, async () => null);
    await fetch("https://hub.example/v1/summary", { method: "GET", headers: {} });
    const { argv, init } = calls[0] ?? { argv: [], init: undefined };
    expect(argv).not.toContain("@-");
    expect(init).toBeUndefined();
  });

  it("トークンを読めなければ curl を呼ばず、hubRequest では hub_unreachable になる", async () => {
    const { run, calls } = recordingRun();
    const fetch = createCurlHubFetch(run, () =>
      readHubToken("/run/secrets/missing", async () => {
        throw new Error("ENOENT");
      }),
    );
    await expect(
      hubRequest(fetch, "https://hub.example", "GET", "/v1/summary"),
    ).rejects.toMatchObject({ code: "hub_unreachable" });
    expect(calls).toHaveLength(0);
  });

  it("トークンは呼び出しのたびに読み直す (ファイルの差し替えに追従する)", async () => {
    const { run, calls } = recordingRun();
    const tokens = ["first", "second"];
    const fetch = createCurlHubFetch(run, async () => tokens.shift() ?? null);
    await fetch("https://hub.example/v1/summary", { method: "GET", headers: {} });
    await fetch("https://hub.example/v1/summary", { method: "GET", headers: {} });
    expect(calls.map((c) => c.init?.stdin)).toEqual([
      "Authorization: Bearer first\n",
      "Authorization: Bearer second\n",
    ]);
  });
});
