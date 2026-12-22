// FIX-32: ローカルの Runner は QT_HUB_TOKEN_FILE のトークンを Authorization に付ける
import { describe, expect, it } from "vitest";
import type { ProcessRun } from "../src/caps.js";
import { parseHubTokenText, resolveHubTokenFile } from "../src/hub-token.js";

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
