import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { antigravitySpec, parseAntigravityEvents } from "../src/adapters/antigravity.js";
import { createAntigravityAdapter } from "../src/adapters/antigravity.js";
import { createHeadlessCliAdapter, parseCliEvents } from "../src/adapters/cli-common.js";
import { parseCodexEvents } from "../src/adapters/codex.js";
import { createCodexAdapter } from "../src/adapters/codex.js";
import type { Caps } from "../src/caps.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const report = {
  lease_id: "lse_0123456789abcdef",
  task_id: "tsk_0123456789abcdef",
  status: "done",
  summary: "できました",
  pr: "sample-team/demo#7",
  branch: "qt/tsk_0123456789abcdef-work",
  questions: [],
  artifacts: [],
};
// GNU の stat -f はファイルシステムの表示を出し、"%m" をファイル名と取って失敗する
const GNU_STAT = `#!/bin/sh
if [ "$1" = "-f" ]; then printf '  File: "x"\\n    ID: 0 Namelen: 255\\n'; exit 1; fi
if [ "$1" = "-c" ]; then echo 1796978304; exit 0; fi
exit 1
`;
const BSD_STAT = `#!/bin/sh
if [ "$1" = "-c" ]; then echo "stat: illegal option -- c" >&2; exit 1; fi
if [ "$1" = "-f" ]; then echo 1796978304; exit 0; fi
exit 1
`;
const reportText = `終わりました。\n\`\`\`qt-report\n${JSON.stringify(report)}\n\`\`\`\n`;

function ctx(kind: string, platform = "darwin"): LeaseWithContext {
  return {
    lease: {
      id: "lse_0123456789abcdef",
      agent_id: `${kind}-mac-b`,
      task_id: "tsk_0123456789abcdef",
      external_ref: { run_dir: `/Users/test/.local/share/quartetto/${kind}/lse_0123456789abcdef` },
    },
    worker: {
      id: `${kind}-mac-b`,
      kind,
      capabilities: [],
      config: {
        ...AGENT_CONFIG[kind as "codex" | "antigravity"],
        ssh_host: "mac-b",
        platform,
      },
    },
    project: { id: "demo", repo: "sample-team/demo", config: { ...PROJECT_CONFIG } },
    task: { id: "tsk_0123456789abcdef", title: "タスク" },
  };
}

/** ホスト側の応答をスクリプトの中身で出し分ける fake */
function fakeCaps(opts: { snapshot?: string; gitDirs?: string } = {}) {
  const scripts: string[] = [];
  const caps = {
    processRun: async (argv: readonly string[]) => {
      const script = argv[0] === "ssh" ? (argv[2] ?? "") : (argv[2] ?? argv[1] ?? "");
      scripts.push(script);
      if (script.includes('printf %s "$HOME"'))
        return { exitCode: 0, stdout: "/Users/test", stderr: "" };
      // codex の --add-dir のための git dir の確かめ。空なら git のリポジトリでない作業フォルダ
      if (script.includes("absolute-git-dir")) {
        const gitDirs =
          opts.gitDirs ??
          "/Users/test/Documents/GitHub/demo/.git\n/Users/test/Documents/GitHub/demo/.git\n";
        return { exitCode: gitDirs ? 0 : 1, stdout: gitDirs, stderr: "" };
      }
      if (script.includes("QT_EVENTS_BEGIN")) {
        return { exitCode: 0, stdout: opts.snapshot ?? "", stderr: "" };
      }
      if (script.includes("nohup")) return { exitCode: 0, stdout: "4321\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    toolCall: async () => ({ result: { head: { ref: "qt/tsk_0123456789abcdef-work" } } }),
  } as unknown as Caps;
  return { caps, scripts };
}

function snapshot(parts: {
  alive: boolean;
  exit?: number;
  mtime?: number;
  events?: string;
  last?: string;
  err?: string;
  sid?: string;
}): string {
  return [
    parts.alive ? "QT_ALIVE" : "QT_DEAD",
    ...(parts.exit !== undefined ? [`QT_EXIT:${parts.exit}`] : []),
    `QT_MTIME:${parts.mtime ?? 0}`,
    "QT_EVENTS_BEGIN",
    parts.events ?? "",
    "QT_EVENTS_END",
    "QT_LAST_BEGIN",
    parts.last ?? "",
    "QT_LAST_END",
    "QT_ERR_BEGIN",
    parts.err ?? "",
    "QT_ERR_END",
    "QT_SID_BEGIN",
    parts.sid ?? "",
    "QT_SID_END",
  ].join("\n");
}

describe("codex のイベント解釈", () => {
  it("thread.started からセッション、agent_message から最後の文を取る", () => {
    const events = parseCodexEvents(
      [
        JSON.stringify({
          type: "thread.started",
          thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53",
        }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "途中" } }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "最後" } }),
        JSON.stringify({ type: "turn.completed", usage: {} }),
      ].join("\n"),
    );
    expect(events.sessionId).toBe("0199a213-81c0-7800-8aa1-bbab2a035a53");
    expect(events.finalText).toBe("最後");
    expect(events.errorText).toBeNull();
  });

  it("turn.failed と error を失敗として取る", () => {
    expect(parseCodexEvents(JSON.stringify({ type: "error", message: "boom" })).errorText).toBe(
      "boom",
    );
    expect(
      parseCodexEvents(
        JSON.stringify({ type: "turn.failed", error: { message: "usage limit reached" } }),
      ).errorText,
    ).toBe("usage limit reached");
  });
});

describe("antigravity のイベント解釈", () => {
  it("init から会話 ID、result の SUCCESS から最後の文を取る", () => {
    const events = parseAntigravityEvents(
      [
        JSON.stringify({ event: "init", conversation_id: "c3b66b04", init: { cwd: "/x" } }),
        JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "答え" } }),
      ].join("\n"),
    );
    expect(events.sessionId).toBe("c3b66b04");
    expect(events.finalText).toBe("答え");
  });

  it("WAITING は入力待ち、ERROR は失敗として取る", () => {
    const waiting = parseAntigravityEvents(
      JSON.stringify({
        event: "result",
        result: { status: "WAITING", response: "どちらにしますか" },
      }),
    );
    expect(waiting.waiting).toBe(true);
    expect(waiting.finalText).toBe("どちらにしますか");
    const error = parseAntigravityEvents(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "authentication required" },
      }),
    );
    expect(error.errorText).toBe("authentication required");
  });
});

describe("codex アダプター", () => {
  it("start は前置き入りの指示書と run.sh を置き、nohup で起動する", async () => {
    const { caps, scripts } = fakeCaps();
    const adapter = createCodexAdapter(caps);
    const lease = ctx("codex");
    lease.lease.external_ref = {};
    const out = await adapter.start(lease, "# 目的\nやる\n# 報告\n```qt-report\n{}\n```\n");
    expect(out.external_ref.run_dir).toBe(
      "/Users/test/.local/share/quartetto/codex/lse_0123456789abcdef",
    );
    const launch = scripts.find((s) => s.includes("nohup")) ?? "";
    expect(launch).toContain("base64 -d");
    // run.sh の中身 (base64) に codex exec の形が入っている
    const b64 = [...launch.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => m[1] ?? "");
    const decoded = b64.map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
    expect(decoded).toContain("# CLI エージェントへの決まり (Codex)");
    expect(decoded.indexOf("# CLI エージェントへの決まり")).toBeLessThan(decoded.indexOf("# 報告"));
    expect(decoded).toContain("codex");
    // 非対話実行の形。モデルは config が null なので既定を -m で渡す。
    // .git は sandbox で読み取り専用になるので、git dir を --add-dir で書き込める範囲に足す。
    // 共通の git dir が同じ場所なら --add-dir は1つだけ。push のため network_access を開ける
    expect(decoded).toContain(
      "exec -C . -m 'gpt-6.2-sol' -s workspace-write --add-dir '/Users/test/Documents/GitHub/demo/.git' -c 'sandbox_workspace_write.network_access=true' -c 'approval_policy=\"never\"' --json",
    );
    expect(decoded.match(/--add-dir/g)).toHaveLength(1);
    expect(decoded).not.toContain("organizer-tokens");
    // --ephemeral を付けるとセッションが残らず resume できないので付けない
    expect(decoded).not.toContain("--ephemeral");
    expect(decoded).toMatch(/-o '[^']*\/last\.txt'/);
  });

  it("worktree では共通の git dir も --add-dir に足す", async () => {
    const { caps, scripts } = fakeCaps({
      gitDirs:
        "/Users/test/Documents/GitHub/demo/.git/worktrees/demo-wt\n/Users/test/Documents/GitHub/demo/.git\n",
    });
    const lease = ctx("codex");
    lease.lease.external_ref = {};
    await createCodexAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const decoded = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(decoded).toContain(
      "--add-dir '/Users/test/Documents/GitHub/demo/.git/worktrees/demo-wt' --add-dir '/Users/test/Documents/GitHub/demo/.git'",
    );
    expect(decoded.match(/--add-dir/g)).toHaveLength(2);
  });

  it("git のリポジトリでない作業フォルダでは --add-dir を足さずに起こす", async () => {
    const { caps, scripts } = fakeCaps({ gitDirs: "" });
    const lease = ctx("codex");
    lease.lease.external_ref = {};
    await createCodexAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const decoded = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(decoded).toContain("exec -C .");
    expect(decoded).not.toContain("--add-dir");
  });

  it("ホスト別に指定した空白と日本語を含むフォルダで Codex を起動する", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("codex");
    lease.lease.host_id = "laptop";
    lease.project.config.repo_paths = { laptop: "~/作業 場所/個人用" };
    await createCodexAdapter(caps).start(lease, "# 目的\n確認\n# 報告\n結果");
    const decoded = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(decoded).toContain(`cd "$HOME"/'作業 場所/個人用'`);
    expect(scripts.some((s) => s.includes(`cd "$HOME"/'作業 場所/個人用' || exit 1`))).toBe(true);
  });

  it("整理役の lease では別の clone で起こし、トークンのフォルダだけを --add-dir に足す", async () => {
    const { caps, scripts } = fakeCaps({
      gitDirs:
        "/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef/.git\n/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef/.git\n",
    });
    const lease = ctx("codex");
    lease.lease.external_ref = {
      organizer: true,
      prepared_workdir: "/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef",
      organizer_token_file: "~/.local/share/quartetto/organizer-tokens/tsk_0123456789abcdef/token",
    };
    const brief =
      "# 目的\nトークンは `~/.local/share/quartetto/organizer-tokens/tsk_0123456789abcdef/token` から QT_ORGANIZER_TOKEN に読む\n# 報告\nx\n";
    await createCodexAdapter(caps).start(lease, brief);
    const decoded = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    // 作業フォルダは人間の clone ではなく整理役用の別の clone
    expect(decoded).toContain(
      "cd '/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef'",
    );
    expect(decoded).not.toContain("$HOME/Documents/GitHub/demo");
    // sandbox の読める・書ける範囲には git dir とトークンのフォルダだけを足す (状態フォルダ全体は足さない)
    expect(decoded).toContain(
      "--add-dir '/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef/.git' --add-dir \"$HOME/.local/share/quartetto/organizer-tokens/tsk_0123456789abcdef\"",
    );
    expect(decoded.match(/--add-dir/g)).toHaveLength(2);
    expect(decoded).not.toContain('--add-dir "$HOME/.local/share/quartetto"');
    // 指示書にはトークンの場所と変数名だけがあり、値は無い
    expect(decoded).toContain("organizer-tokens/tsk_0123456789abcdef/token");
    expect(decoded).toContain("QT_ORGANIZER_TOKEN");
    expect(decoded).not.toContain("qto_secret_value");
  });

  it("整理役で git dir が読めなくてもトークンのフォルダは --add-dir に足す", async () => {
    const { caps, scripts } = fakeCaps({ gitDirs: "" });
    const lease = ctx("codex");
    lease.lease.external_ref = {
      organizer: true,
      prepared_workdir: "/Users/test/.local/share/quartetto/workdirs/demo-lse_0123456789abcdef",
    };
    await createCodexAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const decoded = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(decoded).toContain(
      '--add-dir "$HOME/.local/share/quartetto/organizer-tokens/tsk_0123456789abcdef"',
    );
    expect(decoded.match(/--add-dir/g)).toHaveLength(1);
  });

  it("実行中は working で、イベントの更新時刻を活動時刻として返す", async () => {
    const events = [
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", command: "bash -lc ls" },
      }),
    ].join("\n");
    const { caps } = fakeCaps({ snapshot: snapshot({ alive: true, mtime: 1764554400, events }) });
    const status = await createCodexAdapter(caps).status(ctx("codex"));
    expect(status.state).toBe("working");
    if (status.state === "working") {
      expect(status.note).toBe("bash -lc ls");
      expect(status.last_activity_at).toBe(new Date(1764554400_000).toISOString());
    }
  });

  it("終わって最後のメッセージに qt-report があれば finished (EX-05 検証つき)", async () => {
    const { caps } = fakeCaps({
      snapshot: snapshot({ alive: false, exit: 0, events: "", last: reportText }),
    });
    const status = await createCodexAdapter(caps).status(ctx("codex"));
    expect(status.state).toBe("finished");
  });

  it("使用量の上限のエラーは usage_limited", async () => {
    const events = JSON.stringify({
      type: "error",
      message: "usage limit reached, try again later",
    });
    const { caps } = fakeCaps({ snapshot: snapshot({ alive: false, exit: 1, events }) });
    const status = await createCodexAdapter(caps).status(ctx("codex"));
    expect(status).toEqual({ state: "usage_limited" });
  });

  it.each([
    ["/tmp/qt-runner-1/lse_d429a0123456789a/run.sh: 4: codex: not found", 127, "failed"],
    ["/tmp/quota/bin/codex: not found", 127, "failed"],
    ["/tmp/429/codex: failed", 1, "failed"],
    ["request 14290 failed", 1, "failed"],
    ["HTTP 429", 1, "usage_limited"],
  ] as const)("stderr の識別子と HTTP の状態を区別する (%s)", async (err, exit, state) => {
    const { caps } = fakeCaps({ snapshot: snapshot({ alive: false, exit, err }) });
    expect((await createCodexAdapter(caps).status(ctx("codex"))).state).toBe(state);
  });

  it("実行中の send は断り、終わった後は resume で送る", async () => {
    const alive = fakeCaps({ snapshot: snapshot({ alive: true, events: "" }) });
    await expect(createCodexAdapter(alive.caps).send(ctx("codex"), "直して")).rejects.toThrow(
      "実行中は送れません",
    );
    const events = JSON.stringify({ type: "thread.started", thread_id: "t-9" });
    const done = fakeCaps({ snapshot: snapshot({ alive: false, exit: 0, events }) });
    await createCodexAdapter(done.caps).send(ctx("codex"), "直して");
    const launch = done.scripts.find((s) => s.includes("nohup")) ?? "";
    const b64 = [...launch.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => m[1] ?? "");
    const decoded = b64.map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
    expect(decoded).toContain("resume");
    expect(decoded).toContain("t-9");
    // resume は -s を受け付けないので sandbox は -c で渡し、push のため network_access も開ける
    expect(decoded).toContain(
      "exec resume 't-9' -m 'gpt-6.2-sol' -c 'sandbox_mode=\"workspace-write\"' -c 'sandbox_workspace_write.network_access=true' -c 'approval_policy=\"never\"' --json",
    );
    expect(decoded).not.toContain("-s workspace-write");
    // 続きは最初の実行の書き込める範囲を引き継ぐので --add-dir も writable_roots も足さない
    expect(decoded).not.toContain("--add-dir");
    expect(decoded).not.toContain("writable_roots");
  });
});

describe("CLI のエージェントの config に既定を補わない", () => {
  it("cli_path が無ければ codex を補わずに start を誤りにする", async () => {
    const { caps } = fakeCaps();
    const lease = ctx("codex");
    lease.lease.external_ref = {};
    const { cli_path: _omit, ...config } = lease.worker.config;
    lease.worker.config = config;
    await expect(createCodexAdapter(caps).start(lease, "指示書")).rejects.toThrow(
      "config.cli_path がありません",
    );
  });
});

/** 起こしの1行に base64 で埋めた run.sh などの中身 */
function decodedScripts(launch: string): string {
  const b64 = [...launch.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => m[1] ?? "");
  return b64.map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
}

describe("antigravity アダプター", () => {
  it("start の run.sh は agy -p --output-format stream-json --dangerously-skip-permissions", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("antigravity");
    lease.lease.external_ref = {};
    await createAntigravityAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const launch = scripts.find((s) => s.includes("nohup")) ?? "";
    const b64 = [...launch.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => m[1] ?? "");
    const decoded = b64.map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
    expect(decoded).toContain("agy");
    expect(decoded).toContain("--output-format");
    expect(decoded).toContain("stream-json");
    expect(decoded).toContain("--dangerously-skip-permissions");
    expect(decoded).toContain("# CLI エージェントへの決まり (Antigravity)");
  });

  it("Mac の台では qt-gui-run で GUI のセッションに入れて起こし、取り消しで LaunchAgent も外す", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("antigravity");
    lease.lease.external_ref = {};
    const adapter = createAntigravityAdapter(caps);
    const ref = await adapter.start(lease, "# 目的\nやる\n# 報告\nx\n");
    const launch = scripts.find((s) => s.includes("nohup")) ?? "";
    expect(launch).toContain('nohup "$(command -v qt-gui-run');
    expect(launch).toContain('--env "PATH=$PATH:');
    expect(launch).toContain("--label 'org.quartetto.antigravity-lse_0123456789abcdef'");
    expect(launch).toContain("-- /bin/sh '/Users/test/.local/share/quartetto/antigravity/");
    const runSh = decodedScripts(launch);
    expect(runSh).toContain("qt_bin='agy'");
    expect(runSh).toContain(
      '"$HOME/.local/libexec/antigravity-cli/antigravity" --help </dev/null >/dev/null 2>&1 &',
    );
    expect(runSh).toContain('else qt_bin="$HOME/.local/libexec/antigravity-cli/antigravity"; fi');
    expect(runSh).toContain('"$qt_bin"');
    expect(runSh).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=true");
    expect(runSh).toContain(
      'xattr -d com.apple.quarantine "$HOME/.local/libexec/antigravity-cli/antigravity"',
    );
    lease.lease.external_ref = ref.external_ref;
    await adapter.cancel?.(lease);
    expect(scripts.at(-1)).toContain(
      'launchctl bootout "gui/$(id -u)/org.quartetto.antigravity-lse_0123456789abcdef"',
    );
  });

  it("Linux の台では run.sh をそのまま nohup で起こす", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("antigravity", "linux");
    lease.lease.external_ref = {};
    await createAntigravityAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const launch = scripts.find((s) => s.includes("nohup")) ?? "";
    expect(launch).toContain("nohup sh '/Users/test/.local/share/quartetto/antigravity/");
    expect(launch).not.toContain("qt-gui-run");
    expect(decodedScripts(launch)).not.toContain("libexec");
  });

  it("cli_path の場所に本体が無い台では、PATH の同じ名前の本体で動かす", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("antigravity", "linux");
    lease.lease.external_ref = {};
    lease.worker.config = { ...lease.worker.config, cli_path: "/opt/homebrew/bin/agy" };
    await createAntigravityAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const runSh = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(runSh).toContain("qt_bin='/opt/homebrew/bin/agy'");
    expect(runSh).toContain(
      `[ -x "$qt_bin" ] || qt_bin=$(command -v 'agy' || printf %s "$qt_bin")`,
    );
    expect(runSh).toContain('"$qt_bin" -p');
    expect(runSh).not.toContain("'/opt/homebrew/bin/agy' -p");
  });

  it("cli_path が ~/ で始まれば、run.sh の qt_bin は $HOME を展開する形で書く", async () => {
    const { caps, scripts } = fakeCaps();
    const lease = ctx("antigravity", "linux");
    lease.lease.external_ref = {};
    lease.worker.config = {
      ...lease.worker.config,
      cli_path: "~/.local/libexec/antigravity-cli/antigravity",
    };
    await createAntigravityAdapter(caps).start(lease, "# 目的\nやる\n# 報告\nx\n");
    const runSh = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(runSh).toContain(`qt_bin="$HOME"/'.local/libexec/antigravity-cli/antigravity'`);
    expect(runSh).not.toContain("qt_bin='~/");
    // 本体が無い台では PATH の同じ名前へ落とす流れはそのまま
    expect(runSh).toContain(
      `[ -x "$qt_bin" ] || qt_bin=$(command -v 'antigravity' || printf %s "$qt_bin")`,
    );
  });

  it("lease に控えた Claude の別名は、続きを送るときも --model に渡さない", async () => {
    const events = JSON.stringify({ event: "init", conversation_id: "c-7" });
    const { caps, scripts } = fakeCaps({ snapshot: snapshot({ alive: false, exit: 0, events }) });
    const lease = ctx("antigravity");
    lease.lease.external_ref = { ...lease.lease.external_ref, model: "sonnet", work_kind: "code" };
    await createAntigravityAdapter(caps).send(lease, "続けて");
    const runSh = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(runSh).toContain("--conversation 'c-7'");
    expect(runSh).not.toContain("--model");
  });

  it("続きが失敗して events.jsonl から会話が消えても、控えた会話へ送り、送るたびに控え直す", async () => {
    const events = JSON.stringify({
      event: "result",
      result: { conversation_id: "", status: "ERROR", error: "invalid model selection" },
    });
    const { caps, scripts } = fakeCaps({
      snapshot: snapshot({ alive: false, exit: 1, events, sid: "c-7" }),
    });
    await createAntigravityAdapter(caps).send(ctx("antigravity"), "出し直して");
    const runSh = decodedScripts(scripts.find((s) => s.includes("nohup")) ?? "");
    expect(runSh).toContain("--conversation 'c-7'");
    expect(scripts.find((s) => s.includes("nohup"))).toContain("/session_id");
  });

  it("WAITING で終わったら needs_input", async () => {
    const events = JSON.stringify({
      event: "result",
      result: { status: "WAITING", response: "どちらにしますか" },
    });
    const { caps } = fakeCaps({ snapshot: snapshot({ alive: false, exit: 0, events }) });
    const status = await createAntigravityAdapter(caps).status(ctx("antigravity"));
    expect(status).toEqual({ state: "needs_input", questions: ["どちらにしますか"] });
  });

  it("SUCCESS の response に qt-report があれば finished", async () => {
    const events = JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: reportText },
    });
    const { caps } = fakeCaps({ snapshot: snapshot({ alive: false, exit: 0, events }) });
    const status = await createAntigravityAdapter(caps).status(ctx("antigravity"));
    expect(status.state).toBe("finished");
  });

  it.each([
    ["GNU (Linux のエージェント)", GNU_STAT],
    ["BSD (Mac のエージェント)", BSD_STAT],
  ])("出力の更新時刻を %s の stat で数として読む", async (_label, fakeStat) => {
    const { caps, scripts } = fakeCaps({ snapshot: snapshot({ alive: true }) });
    await createAntigravityAdapter(caps).status(ctx("antigravity"));
    const read = scripts.find((s) => s.includes("QT_EVENTS_BEGIN")) ?? "";
    const lines = read.split("\n").filter((l) => l.startsWith("MT=") || l.includes("QT_MTIME"));
    const bin = mkdtempSync(join(tmpdir(), "qt-stat-"));
    writeFileSync(join(bin, "stat"), fakeStat, { mode: 0o755 });
    const out = execFileSync("/bin/sh", ["-c", `DIR=${bin}\n${lines.join("\n")}`], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    expect(out.trim()).toBe("QT_MTIME:1796978304");
  });

  it("共通基盤は spec だけで作れる (antigravitySpec)", async () => {
    const { caps } = fakeCaps({
      snapshot: snapshot({ alive: true, mtime: 1764554400, events: "" }),
    });
    const status = await createHeadlessCliAdapter(caps, antigravitySpec).status(ctx("antigravity"));
    expect(status.state).toBe("working");
  });
});

it("CLI のログは案内文と不完全な JSON 行を除いて順番に解釈する", () => {
  const text = ["notice", '{"value":"a"}', "{", '  {"value":"b"}', '{"val'].join("\n");
  expect(
    parseCliEvents(text, (out, event) => {
      out.note = (out.note ?? "") + event.value;
    }).note,
  ).toBe("ab");
});
