import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { workerConfigProblems } from "@quartetto/core/pure/worker";
import { describe, expect, it, vi } from "vitest";
import { localCaps } from "../runner/runtime.js";
import { createClaudeApiAdapter, parseClaudeStreamEvents } from "../src/adapters/claude-api.js";
import { parseHeadlessClaudeEvents } from "../src/adapters/claude-headless.js";
import type { Caps } from "../src/caps.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const LEASE = "lse_0123456789abcdef";
const TASK = "tsk_0123456789abcdef";

function ctx(externalRef: Record<string, unknown> = {}): LeaseWithContext {
  return {
    lease: { id: LEASE, agent_id: "api-mac", task_id: TASK, external_ref: externalRef },
    worker: {
      id: "api-mac",
      kind: "claude-api",
      capabilities: [],
      config: { ...AGENT_CONFIG["claude-api"] },
    },
    project: { id: "demo", repo: "sample-team/demo", config: { ...PROJECT_CONFIG } },
    task: { id: TASK, title: "タスク" },
  };
}

/** Claude API エージェント + 提供先の行 + 台の行。鍵・接続先・モデルは提供先が持つ */
function providerCtx(authEnv?: string): LeaseWithContext {
  const base = ctx();
  return {
    ...base,
    lease: { ...base.lease, agent_id: "claude-api", provider_id: "provider-a" },
    worker: { ...base.worker, config: { one_lease_per_project: false } },
    agent: {
      id: "claude-api",
      kind: "claude-api",
      config: { cli_path: "~/.local/libexec/claude-code/claude" },
    },
    provider: {
      id: "provider-a",
      name: "Provider A",
      base_url: "https://api.example.com/anthropic",
      auth_env: authEnv ?? "ANTHROPIC_API_KEY",
      api_key_file: "provider-a",
      model: "provider/model-x:free",
    },
    host: {
      id: "mac-a",
      access_policy: null,
      config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/Documents/GitHub" },
    },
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
  it("再割り当てでも互換 API は提供元のモデル、通常の API は指定モデルを使う", () => {
    const adapter = createClaudeApiAdapter(fakeCaps().caps);
    expect(adapter.modelForAssignment?.(providerCtx(), "opus")).toBe("provider/model-x:free");
    expect(adapter.modelForAssignment?.(ctx(), "opus")).toBe("opus");
  });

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

  it("互換 API の Bearer 認証に限り apiKeySource が none でも最終応答を読める", () => {
    const init = ev({
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      session_id: "thread",
    });
    const result = (text: string) =>
      ev({ type: "result", subtype: "success", is_error: false, result: text });
    const events = [init, result("最初"), init, result("指示を処理")].join("\n");
    const bearer = providerCtx("ANTHROPIC_AUTH_TOKEN");
    expect(parseClaudeStreamEvents(events, bearer)).toMatchObject({
      finalText: "指示を処理",
      errorText: null,
    });
    expect(parseClaudeStreamEvents(events, providerCtx("ANTHROPIC_API_KEY")).finalText).toBeNull();
    expect(parseClaudeStreamEvents(events, ctx()).finalText).toBeNull();
    expect(
      parseClaudeStreamEvents(events.replaceAll("none", "oauth"), bearer).finalText,
    ).toBeNull();
    expect(
      parseClaudeStreamEvents([init, result("最初"), init].join("\n"), bearer).finalText,
    ).toBeNull();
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
    expect(workerConfigProblems("claude-api", { ...AGENT_CONFIG["claude-api"] })).toEqual([]);
    const { api_key_file: _, ...missing } = AGENT_CONFIG["claude-api"];
    expect(workerConfigProblems("claude-api", missing)).toEqual(["config.api_key_file"]);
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
    expect(run).toContain('ANTHROPIC_API_KEY="$KEY"');
    expect(run).not.toMatch(/\benv [^;\n]*\$KEY/);
    expect(run).toContain("-p --output-format stream-json --verbose");
    expect(run).toContain("--input-format stream-json --replay-user-messages");
    expect(out.external_ref.live_input).toBe(true);
    expect(run).toContain("--permission-mode bypassPermissions");
    expect(run).toContain("--model 'sonnet'");
    expect(run).toContain("# CLI エージェントへの決まり (Claude（API）)");
    // base_url の無い行は提供元の変数を何も足さない
    expect(run).not.toContain("ANTHROPIC_BASE_URL=");
    expect(run).not.toContain("ANTHROPIC_AUTH_TOKEN=");
    expect(run).not.toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
  });

  it("既存の提供先の設定でも端末用の鍵は選べない", async () => {
    const { caps } = fakeCaps();
    const lease = providerCtx("ANTHROPIC_AUTH_TOKEN");
    if (!lease.provider) throw new Error("設定がありません");
    const provider = { ...lease.provider, api_key_file: "~/.config/quartetto/keys/hub" };
    await expect(
      createClaudeApiAdapter(caps).start({ ...lease, provider }, "test", { model: "sonnet" }),
    ).rejects.toThrow("api_key_file");
  });

  it("作業ホストで選んだ設定の中だけで API 鍵を探す", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeApiAdapter(caps).start(providerCtx("ANTHROPIC_AUTH_TOKEN"), "test", {
      model: "sonnet",
    });
    const shell = decodedLaunch(scripts).match(/KEY=\$\((qt_config_dir=.+?fi)\)/)?.[1];
    if (!shell) throw new Error("鍵の解決処理がありません");
    const home = mkdtempSync(join(tmpdir(), "qt api-"));
    try {
      const base = join(home, "other profile");
      for (const dir of [
        join(home, ".config/quartetto/providers"),
        join(base, "providers"),
        join(base, "keys"),
      ])
        mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, ".config/quartetto/providers/provider-a"), "wrong");
      const read = () =>
        execFileSync("/bin/sh", ["-c", shell], {
          env: {
            HOME: home,
            QT_CONNECTION_FILE: join(base, "connection.json"),
            PATH: "/bin:/usr/bin",
          },
          stdio: ["ignore", "pipe", "ignore"],
        }).toString();
      expect(read).toThrow();
      writeFileSync(join(base, "keys/provider-a"), "legacy");
      expect(read()).toBe("legacy");
      writeFileSync(join(base, "providers/provider-a"), "correct");
      expect(read()).toBe("correct");
      vi.stubEnv("QT_CONNECTION_FILE", join(base, "connection.json"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("QT_ADMIN_TOKEN_FILE", "admin");
      vi.stubEnv("QT_RUNNER_TOKEN_FILE", "runner");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "deploy");
      const runner = localCaps(vi.fn(), "desk");
      const command = `test -z "$QT_ADMIN_TOKEN_FILE$QT_RUNNER_TOKEN_FILE$CLOUDFLARE_API_TOKEN" || exit 1; ${shell}`;
      const out = await runner.processRun(["/bin/sh", "-c", command], { cwd: home });
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toBe("correct");
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("base_url のある行は提供元へつなぎ、鍵・モデル・余分な通信の止めを渡して Anthropic の鍵を残さない", async () => {
    const { caps, scripts } = fakeCaps();
    const out = await createClaudeApiAdapter(caps).start(
      providerCtx("ANTHROPIC_AUTH_TOKEN"),
      "QT-BRANCH: qt/tsk_0123456789abcdef-work\n# 目的\nやる\n# 報告\n```qt-report\n{}\n```\n",
      { model: "sonnet" },
    );
    const run = decodedLaunch(scripts);
    // 鍵はファイルの中身そのもの (claude-sdk-chat の設定ではないので plutil を使わない)
    expect(run).toContain("tr -d '[:space:]' < \"$qt_config_dir/keys/provider-a\"");
    expect(run).toContain("$qt_config_dir/providers/provider-a");
    expect(run).toContain("QT_CONNECTION_FILE:-");
    expect(run).toContain("XDG_CONFIG_HOME:-");
    expect(run).not.toContain("plutil");
    expect(run).toContain(
      "unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL",
    );
    expect(run).toContain("ANTHROPIC_BASE_URL='https://api.example.com/anthropic'");
    expect(run).toContain('ANTHROPIC_AUTH_TOKEN="$KEY"');
    // Anthropic の鍵の変数には何も入れない (外す指定だけ)
    expect(run).not.toContain('ANTHROPIC_API_KEY="$KEY"');
    expect(run).not.toMatch(/ANTHROPIC_API_KEY=/);
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ]) {
      expect(run).toContain(`${name}='provider/model-x:free'`);
    }
    expect(run).toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1");
    // work_kind の別名でなく提供元のモデルで起こす
    expect(run).toContain("--model 'provider/model-x:free'");
    expect(run).not.toContain("--model 'sonnet'");
    expect(out.external_ref).toMatchObject({ model: "provider/model-x:free" });
  });

  it("auth_env が無ければ提供元の鍵も ANTHROPIC_API_KEY で渡す", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeApiAdapter(caps).start(
      providerCtx(),
      "QT-BRANCH: qt/tsk_0123456789abcdef-work\n# 目的\nやる\n# 報告\n```qt-report\n{}\n```\n",
      { model: "opus" },
    );
    const run = decodedLaunch(scripts);
    expect(run).toContain('ANTHROPIC_API_KEY="$KEY"');
    expect(run).not.toContain('ANTHROPIC_AUTH_TOKEN="$KEY"');
    expect(run).toContain("ANTHROPIC_BASE_URL='https://api.example.com/anthropic'");
  });

  it("ANTHROPIC_AUTH_TOKEN で動いた init は契約のログインとみなさない", () => {
    const out = parseClaudeStreamEvents(
      [
        ev({
          type: "system",
          subtype: "init",
          session_id: "s-2",
          apiKeySource: "ANTHROPIC_AUTH_TOKEN",
        }),
        ev({ type: "result", subtype: "success", is_error: false, result: "済み" }),
      ].join("\n"),
    );
    expect(out).toMatchObject({ finalText: "済み", errorText: null });
  });

  it("書きかけのあるフォルダでは起こさない", async () => {
    const caps = {
      processRun: async () => ({ exitCode: 0, stdout: "QT_DIRTY changes=3\n", stderr: "" }),
    } as unknown as Caps;
    await expect(
      createClaudeApiAdapter(caps).start(ctx(), "# 目的\nやる\n", { model: "sonnet" }),
    ).rejects.toThrow("未コミットの変更が 3 件");
  });

  it("preserves an explicitly reported private text artifact through headless status", async () => {
    const text_artifact = "private Claude API deliverable";
    const result = `\`\`\`qt-report\n${ev({
      lease_id: LEASE,
      task_id: TASK,
      status: "done",
      summary: "ready",
      text_artifact,
    })}\n\`\`\``;
    const snapshot = [
      "QT_DEAD",
      "QT_EXIT:0",
      "QT_MTIME:0",
      "QT_EVENTS_BEGIN",
      ev({ type: "result", subtype: "success", result }),
      "QT_EVENTS_END",
      "QT_LAST_BEGIN",
      "QT_LAST_END",
      "QT_ERR_BEGIN",
      "QT_ERR_END",
    ].join("\n");
    const adapter = createClaudeApiAdapter(fakeCaps(snapshot).caps);
    const lease = ctx({ run_dir: `/Users/test/.local/share/quartetto/claude-api/${LEASE}` });
    expect(await adapter.status(lease)).toMatchObject({
      state: "finished",
      report: { text_artifact },
    });
  });

  it("提供元が 429 で断って止まったら usage_limited にする", async () => {
    const snapshot = (events: string, err: string) =>
      [
        "QT_DEAD",
        "QT_EXIT:1",
        "QT_MTIME:0",
        "QT_EVENTS_BEGIN",
        events,
        "QT_EVENTS_END",
        "QT_LAST_BEGIN",
        "QT_LAST_END",
        "QT_ERR_BEGIN",
        err,
        "QT_ERR_END",
      ].join("\n");
    const ref = { run_dir: `/Users/test/.local/share/quartetto/claude-api/${LEASE}` };
    const fromResult = fakeCaps(
      snapshot(
        ev({
          type: "result",
          subtype: "success",
          is_error: true,
          result: "API Error: 429 Too Many Requests",
        }),
        "",
      ),
    );
    expect(await createClaudeApiAdapter(fromResult.caps).status(ctx(ref))).toEqual({
      state: "usage_limited",
    });
    // イベントを出さず stderr だけに 429 が残る止まり方でも同じ
    const fromStderr = fakeCaps(snapshot("", "API Error: 429 rate limit exceeded"));
    expect(await createClaudeApiAdapter(fromStderr.caps).status(ctx(ref))).toEqual({
      state: "usage_limited",
    });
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

it("CLI の認証元が違うときは後から届く完了を成果に使わない", () => {
  const text = [
    ev({ type: "system", subtype: "init", session_id: "one", apiKeySource: "unexpected" }),
    ev({ type: "result", subtype: "success", result: "done" }),
  ].join("\n");
  expect(
    parseHeadlessClaudeEvents(text, (source) =>
      source === "expected" ? null : "認証元が違います",
    ),
  ).toMatchObject({ sessionId: "one", finalText: null, errorText: "認証元が違います" });
});
