import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { executorConfigProblems } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { createClaudeApiAdapter, parseClaudeStreamEvents } from "../src/executors/claude-api.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const LEASE = "lse_0123456789abcdef";
const TASK = "tsk_0123456789abcdef";

function ctx(externalRef: Record<string, unknown> = {}): LeaseWithContext {
  return {
    lease: { id: LEASE, executor_id: "api-mac", task_id: TASK, external_ref: externalRef },
    executor: {
      id: "api-mac",
      kind: "claude-api",
      capabilities: [],
      config: { ...EXECUTOR_CONFIG["claude-api"] },
    },
    project: { id: "demo", repo: "sample-team/demo", config: { ...PROJECT_CONFIG } },
    task: { id: TASK, title: "タスク" },
  };
}

function fakeCaps(snapshot = "") {
  const scripts: string[] = [];
  const caps = {
    processRun: async (argv: readonly string[]) => {
      const script = argv[0] === "ssh" ? (argv[2] ?? "") : (argv[2] ?? argv[1] ?? "");
      scripts.push(script);
      if (script.includes('printf %s "$HOME"'))
        return { exitCode: 0, stdout: "/Users/test", stderr: "" };
      if (script.includes("qt_settings.py"))
        return {
          exitCode: 0,
          stdout: "SETTINGS_WRITTEN\nQT_WORKDIR=/Users/test/Documents/GitHub/demo\n",
          stderr: "",
        };
      if (script.includes("QT_EVENTS_BEGIN")) return { exitCode: 0, stdout: snapshot, stderr: "" };
      if (script.includes("nohup")) return { exitCode: 0, stdout: "4321\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as Caps;
  return { caps, scripts };
}

function decodedLaunch(scripts: string[]): string {
  const launch = scripts.find((s) => s.includes("nohup")) ?? "";
  return [...launch.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)]
    .map((m) => Buffer.from(m[1] ?? "", "base64").toString("utf8"))
    .join("\n");
}

const ev = (o: unknown) => JSON.stringify(o);

describe("claude-api のイベント解釈", () => {
  it("init からセッション、result の success から最後の文を取り、道具の呼び出しを注記にする", () => {
    const out = parseClaudeStreamEvents(
      [
        ev({
          type: "system",
          subtype: "init",
          session_id: "s-1",
          apiKeySource: "ANTHROPIC_API_KEY",
        }),
        ev({
          type: "assistant",
          session_id: "s-1",
          message: {
            content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm test" } }],
          },
        }),
      ].join("\n"),
    );
    expect(out).toMatchObject({ sessionId: "s-1", note: "Bash: pnpm test", errorText: null });
    const done = parseClaudeStreamEvents(
      ev({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "済み",
        session_id: "s-1",
      }),
    );
    expect(done).toMatchObject({ finalText: "済み", errorText: null });
  });

  it("契約のログインで動いたら失敗にする", () => {
    const out = parseClaudeStreamEvents(
      [
        ev({ type: "system", subtype: "init", session_id: "s-1", apiKeySource: "none" }),
        ev({ type: "result", subtype: "success", is_error: false, result: "済み" }),
      ].join("\n"),
    );
    expect(out.errorText).toContain("API キーでなく none");
    expect(out.finalText).toBeNull();
  });

  it("is_error の result は失敗の文として取る", () => {
    const out = parseClaudeStreamEvents(
      ev({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Credit balance is too low",
      }),
    );
    expect(out.errorText).toBe("Credit balance is too low");
  });
});

describe("claude-api アダプター", () => {
  it("config の鍵がそろっていれば Hub の登録で通る", () => {
    expect(executorConfigProblems("claude-api", { ...EXECUTOR_CONFIG["claude-api"] })).toEqual([]);
    const { api_key_file: _, ...missing } = EXECUTOR_CONFIG["claude-api"];
    expect(executorConfigProblems("claude-api", missing)).toEqual(["config.api_key_file"]);
  });

  it("start は作業ブランチと禁止の設定を用意してから、API キーで claude -p を work_kind のモデルで起こす", async () => {
    const { caps, scripts } = fakeCaps();
    const out = await createClaudeApiAdapter(caps).start(
      ctx(),
      "QT-BRANCH: qt/tsk_0123456789abcdef-work\n# 目的\nやる\n# 報告\n```qt-report\n{}\n```\n",
      { model: "sonnet" },
    );
    const prep = scripts.find((s) => s.includes("qt_settings.py")) ?? "";
    expect(prep).toContain('switch -c "qt/tsk_0123456789abcdef-work"');
    expect(prep).toContain(`settings-${LEASE}.json`);
    expect(out.external_ref).toMatchObject({
      run_dir: `/Users/test/.local/share/quartetto/claude-api/${LEASE}`,
      model: "sonnet",
      branch: "qt/tsk_0123456789abcdef-work",
      branch_created: true,
      workdir: "/Users/test/Documents/GitHub/demo",
    });
    const run = decodedLaunch(scripts);
    expect(run).toContain(
      "plutil -extract apiKey raw -o - \"$HOME\"/'.config/claude-sdk-chat/config.json'",
    );
    expect(run).toContain('env -u CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY="$KEY"');
    expect(run).toContain("-p --output-format stream-json --verbose");
    expect(run).toContain("--permission-mode bypassPermissions");
    expect(run).toContain("--model 'sonnet'");
    expect(run).toContain("# CLI 実行先への決まり (Claude（API）)");
  });

  it("書きかけのあるフォルダでは起こさない", async () => {
    const caps = {
      processRun: async () => ({ exitCode: 0, stdout: "QT_DIRTY changes=3\n", stderr: "" }),
    } as unknown as Caps;
    await expect(
      createClaudeApiAdapter(caps).start(ctx(), "# 目的\nやる\n", { model: "sonnet" }),
    ).rejects.toThrow("未コミットの変更が 3 件");
  });

  it("差し戻しは同じセッションを start のモデルで続ける", async () => {
    const snap = [
      "QT_DEAD",
      "QT_EXIT:0",
      "QT_MTIME:0",
      "QT_EVENTS_BEGIN",
      ev({ type: "system", subtype: "init", session_id: "s-9", apiKeySource: "ANTHROPIC_API_KEY" }),
      "QT_EVENTS_END",
      "QT_LAST_BEGIN",
      "QT_LAST_END",
      "QT_ERR_BEGIN",
      "QT_ERR_END",
    ].join("\n");
    const { caps, scripts } = fakeCaps(snap);
    await createClaudeApiAdapter(caps).send(
      ctx({ run_dir: `/Users/test/.local/share/quartetto/claude-api/${LEASE}`, model: "opus" }),
      "直して",
    );
    const run = decodedLaunch(scripts);
    expect(run).toContain("--resume 's-9'");
    expect(run).toContain("--model 'opus'");
    expect(run).toContain("followup.txt");
  });
});
