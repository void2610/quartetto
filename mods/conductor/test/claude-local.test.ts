import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { COMPANION_SCAN_SCRIPT } from "../src/companion-processes.js";
import {
  RETRY_DELAY_SECONDS,
  START_RETRIES,
  WAIT_SESSION_URL_TIMEOUT_MS,
  branchSlug,
  claudeProjectKey,
  createClaudeLocalAdapter,
  localPaths,
  repoDirName,
  unpushedWorkRefusal,
} from "../src/executors/claude-local.js";
import { hostPlatformOf } from "../src/executors/host-platform.js";
import { createAdapter } from "../src/executors/registry.js";
import {
  latestEventActivity,
  publishedArtifacts,
  unreachableMessage,
} from "../src/executors/session-events.js";
import { UNREADABLE_RESPONSE_MESSAGE } from "../src/executors/verify.js";
import { REMOTE_CONTROL_PIDS_SHELL } from "../src/host-shell.js";
import { HubRequestError } from "../src/hub-client.js";
import { LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const SESSION_ID = "session_01EQdUt6wFCtyjnYvabAQFLg";

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    executor_id: "mac-a",
    task_id: "tsk_0123456789abcdef",
    external_ref: {
      session_id: SESSION_ID,
      workdir: "/Users/user/Documents/GitHub/demo",
      branch: "qt/tsk_0123456789abcdef-fix-the-thing",
      branch_created: true,
      host_label: "com.void2610.qt-host-lse_0123456789abcdef",
    },
  },
  executor: {
    id: "mac-a",
    kind: "claude-local",
    capabilities: ["coding", "os:macos"],
    config: {
      ...EXECUTOR_CONFIG["claude-local"],
      ssh_user: "user",
      one_lease_per_project: true,
    },
  },
  project: { id: "demo", repo: "https://github.com/void2610/demo", config: { ...PROJECT_CONFIG } },
  task: { id: "tsk_0123456789abcdef", title: "Fix the thing" },
};

const reportText = [
  "終わりました。",
  "```qt-report",
  JSON.stringify({
    lease_id: "lse_0123456789abcdef",
    task_id: "tsk_0123456789abcdef",
    status: "done",
    summary: "実装しました",
    pr: "void2610/demo#7",
    branch: "qt/tsk_0123456789abcdef-fix-the-thing",
    questions: [],
    artifacts: [],
  }),
  "```",
].join("\n");

interface FakeOptions {
  dirty?: string;
  /** start のスクリプトの出力 (既定は起動できた場合) */
  startOut?: string;
  /** 起動ログにセッションの URL が現れない場合の、起動ログの末尾 */
  spawnFailure?: string;
  /** 起動ログの待ちごとの失敗の文 (順に使い、尽きたら URL が出る)。spawnFailure より優先 */
  spawnFailures?: string[];
  /** FIX-32 (5): Conductor が動いている Mac */
  selfHost?: { relayHost: string | null; hostname: string | null };
  toolImpl?: (tool: string, input: Record<string, unknown>) => unknown;
}

/** ssh のスクリプト内容で応答を切り替える偽 Caps。tool 側は実物の $.tool.call の形に包む */
function fakeCaps(opts: FakeOptions = {}): {
  caps: Caps;
  scripts: string[];
  tools: string[];
  commands: string[];
} {
  const scripts: string[] = [];
  const tools: string[] = [];
  const commands: string[] = [];
  const caps = {
    ...(opts.selfHost ? { selfHost: async () => opts.selfHost } : {}),
    processRun: async (argv: readonly string[]) => {
      // ssh <host> <script> と /bin/sh -c <script> のどちらでも、スクリプトは3番目
      commands.push(`${argv[0]} ${argv[1]}`);
      const script = argv[2] ?? "";
      scripts.push(script);
      if (script === "printenv HOME") return { exitCode: 0, stdout: "/Users/user\n", stderr: "" };
      if (script.includes("echo QT_STARTED"))
        return {
          exitCode: 0,
          stdout: opts.startOut ?? "Switched to a new branch\nTRUST_CREATED\nQT_STARTED\n",
          stderr: "",
        };
      if (script.includes("grep -o")) {
        const queued = opts.spawnFailures?.shift();
        const failure = queued ?? (opts.spawnFailures ? undefined : opts.spawnFailure);
        return {
          exitCode: 0,
          stdout:
            failure !== undefined
              ? `QT_NO_SESSION_URL\n${failure}\n`
              : `https://claude.ai/code/${SESSION_ID}\n`,
          stderr: "",
        };
      }
      if (script.includes("tail -n 5"))
        return { exitCode: 0, stdout: opts.spawnFailure ?? "", stderr: "" };
      if (script.includes("status --porcelain"))
        return { exitCode: 0, stdout: opts.dirty ?? "dirty=0 unpushed=0\n", stderr: "" };
      if (script.includes("echo QT_CLOSED"))
        return { exitCode: 0, stdout: "QT_CLOSED\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    toolCall: async (input: { tool: string } & Record<string, unknown>) => {
      const { tool, ...rest } = input;
      tools.push(tool);
      const impl =
        opts.toolImpl ??
        ((t: string) => {
          if (t.endsWith("get_session"))
            return { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" };
          if (t.endsWith("list_events")) return [{ text: reportText }];
          if (t.endsWith("get_pull_request"))
            return { head: { ref: "qt/tsk_0123456789abcdef-fix-the-thing" } };
          return {};
        });
      const value = impl(tool, rest);
      return { result: [{ type: "text", text: JSON.stringify({ ccr: value }) }] };
    },
  } as unknown as Caps;
  return { caps, scripts, tools, commands };
}

describe("claude-local アダプター (9.3, FIX-10)", () => {
  it("repoDirName と branchSlug と localPaths", () => {
    expect(repoDirName("https://github.com/void2610/demo")).toBe("demo");
    expect(repoDirName("git@github.com:void2610/quartetto.git")).toBe("quartetto");
    expect(repoDirName("void2610/quartetto")).toBe("quartetto");
    expect(branchSlug(ctx)).toBe("fix-the-thing");
    const paths = localPaths(ctx);
    // R-38: worktree を作らず、普段のフォルダで作業する
    expect(paths.repoDir).toBe("$HOME/Documents/GitHub/demo");
    expect(Object.keys(paths)).not.toContain("worktree");
    expect(paths.label).toBe("com.void2610.qt-host-lse_0123456789abcdef");
  });

  it("Claude Code の記録の置き場の名前は英数字以外を - にする (mac-a の実物と同じ)", () => {
    expect(claudeProjectKey("/Users/user/Documents/GitHub/quartetto")).toBe(
      "-Users-user-Documents-GitHub-quartetto",
    );
    expect(claudeProjectKey("/Users/user/Documents/GitHub/color_recollection")).toBe(
      "-Users-user-Documents-GitHub-color-recollection",
    );
  });

  it("start は普段のフォルダで base を最新にして QT-BRANCH を作り、LaunchAgent で spawn して指示書を送る (R-38, 9.3, FIX-22)", async () => {
    const { caps, scripts, tools } = fakeCaps();
    const sent: Record<string, unknown>[] = [];
    const base = caps.toolCall.bind(caps);
    caps.toolCall = async (input) => {
      if (input.tool.endsWith("send_message")) sent.push(input);
      return base(input);
    };
    const out = await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef-fix\nQT-PR: draft\n指示書",
    );
    expect(out.external_ref.session_id).toBe(SESSION_ID);
    expect(out.external_ref.branch).toBe("work/tsk_0123456789abcdef-fix");
    expect(out.external_ref.branch_created).toBe(true);
    expect(out.external_ref.workdir).toBe("/Users/user/Documents/GitHub/demo");
    expect(out.external_ref).not.toHaveProperty("worktree");
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).not.toContain("worktree");
    // 未コミットの変更があれば切り替えずに止める
    expect(startScript).toContain('git -C "$HOME/Documents/GitHub/demo" status --porcelain');
    expect(startScript).toContain("QT_DIRTY");
    const switchBase = startScript.indexOf('git -C "$HOME/Documents/GitHub/demo" switch "$base"');
    const pull = startScript.indexOf('git -C "$HOME/Documents/GitHub/demo" pull --ff-only');
    const create = startScript.indexOf(
      'git -C "$HOME/Documents/GitHub/demo" switch -c "work/tsk_0123456789abcdef-fix"',
    );
    expect(switchBase).toBeGreaterThan(startScript.indexOf("QT_DIRTY"));
    // 作業ブランチ (base 以外) のままの書きかけは止めた Worker の続きとして引き継ぎ、切り替えない
    expect(startScript).toContain(
      'if [ "$cur" = "work/tsk_0123456789abcdef-fix" ] && [ "work/tsk_0123456789abcdef-fix" != "$base" ]; then resume=1',
    );
    const resumeGate = startScript.indexOf('if [ "$resume" = 0 ]; then');
    expect(resumeGate).toBeGreaterThan(startScript.indexOf("QT_RESUME"));
    expect(switchBase).toBeGreaterThan(resumeGate);
    expect(pull).toBeGreaterThan(switchBase);
    expect(create).toBeGreaterThan(pull);
    // F-09: 前のセッションの記録を退避する
    expect(startScript).toContain(
      'mv "$HOME/.claude/projects/-Users-user-Documents-GitHub-demo/bridge-pointer.json"',
    );
    expect(startScript).toContain("hasTrustDialogAccepted");
    expect(startScript).toContain('qt_trust.py" "/Users/user/Documents/GitHub/demo"');
    // FIX-27: 起動は qt-gui-run --keep に寄せる (plist の生成と bootstrap は Mac 側の共通部品)
    expect(startScript).toContain("qt-gui-run");
    expect(startScript).toContain("--keep");
    expect(startScript).toContain('--label "com.void2610.qt-host-lse_0123456789abcdef"');
    expect(startScript).toContain('--workdir "/Users/user/Documents/GitHub/demo"');
    expect(startScript).toContain("remote-control");
    // FIX-30: bypassPermissions と lease ごとの settings (deny 入り) で spawn する
    expect(startScript).toContain("--permission-mode");
    expect(startScript).toContain("bypassPermissions");
    expect(startScript).toContain("settings-lse_0123456789abcdef.json");
    expect(startScript).toContain("qt_settings.py");
    // FIX-48: 書かれる settings に deny と enabledPlugins (同期プラグインと Conductor の mod の無効化) の両方が入る
    expect(startScript).toContain(
      '"quartetto-conductor@synced": False, "quartetto-conductor@quartetto": False}',
    );
    expect(startScript).toContain("mcp__github__merge_pull_request");
    expect(startScript).toContain("Bash(gh pr merge:*)");
    // 無人の Worker が質問の画面を出して止まらないよう拒否する
    expect(startScript).toContain('"AskUserQuestion"');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.session_id).toBe(SESSION_ID);
    expect(sent[0]?.message).toContain("指示書");
    expect(tools).toContain("mcp__claude-code-remote__send_message");
  });

  it("start の settings は Worker が使わない接続・プラグイン・スキル・道具を外し、Worker の道具は残す", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書",
      { model: "sonnet" },
    );
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    const py = startScript.match(/qt_settings\.py" <<'PYEOF'\n([\s\S]*?)\nPYEOF/)?.[1] ?? "";
    const dir = mkdtempSync(join(tmpdir(), "qt-settings-"));
    const out = join(dir, "settings.json");
    execFileSync("python3", ["-c", py, out, "work/x", "main", "sonnet"]);
    const settings = JSON.parse(readFileSync(out, "utf8"));
    rmSync(dir, { recursive: true, force: true });
    expect(settings.disableClaudeAiConnectors).toBe(true);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.model).toBe("sonnet");
    expect(settings.enabledPlugins).toMatchObject({
      "learning-output-style@claude-plugins-official": false,
      "quartetto-conductor@quartetto": false,
    });
    expect(settings.enabledPlugins).not.toHaveProperty("quartetto-worker@quartetto");
    expect(settings.skillOverrides.flow).toBe("off");
    // ゲームの Worker が使うプロジェクトのスキルと、報告に使うスキルは外さない
    for (const kept of ["uloop-launch", "commit", "push", "artifact-design", "run"]) {
      expect(settings.skillOverrides).not.toHaveProperty(kept);
    }
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(["AskUserQuestion", "Workflow", "Bash(git push origin main:*)"]),
    );
    for (const kept of [
      "mcp__claude-code-remote__create_session",
      "mcp__claude-code-remote__archive_session",
    ]) {
      expect(settings.permissions.deny).not.toContain(kept);
    }
  });

  it("start は置き場があれば --plugin-dir で渡し、user スコープの同じ mod を settings で止める", async () => {
    const pluginDir =
      "/Users/user/.local/share/quartetto/worker-plugin/abc1234/plugins/quartetto-worker";
    const withPlugin: LeaseWithContext = {
      ...ctx,
      lease: { ...ctx.lease, external_ref: { worker_plugin_dir: pluginDir } },
    };
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      withPlugin,
      "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書",
    );
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain(`--plugin-dir "${pluginDir}" remote-control --spawn session`);
    expect(startScript).toMatch(/qt_settings\.py" "[^"]+" "work\/x" "\$base" "" "plugin-dir"/);
    const py = startScript.match(/qt_settings\.py" <<'PYEOF'\n([\s\S]*?)\nPYEOF/)?.[1] ?? "";
    const dir = mkdtempSync(join(tmpdir(), "qt-settings-"));
    const out = join(dir, "settings.json");
    execFileSync("python3", ["-c", py, out, "work/x", "main", "", "plugin-dir"]);
    const settings = JSON.parse(readFileSync(out, "utf8"));
    rmSync(dir, { recursive: true, force: true });
    expect(settings.enabledPlugins).toMatchObject({
      "quartetto-worker@quartetto": false,
      "quartetto-worker@synced": false,
    });
  });

  it("start は選んだモデルを lease ごとの settings の model で渡す (remote-control に --model が無いため)", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書",
      { model: "sonnet" },
    );
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain('settings["model"] = model');
    expect(startScript).toMatch(/qt_settings\.py" "[^"]+" "work\/x" "\$base" "sonnet"/);
  });

  it("start はシェルに埋め込めない文字のモデル名を拒む", async () => {
    const { caps } = fakeCaps();
    await expect(
      createClaudeLocalAdapter(caps).start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書", {
        model: 'sonnet"; rm -rf ~',
      }),
    ).rejects.toThrow("モデル名が不正です");
  });

  it("start は作業フォルダに未コミットの変更があれば起動せず needs_input を返す (9.3)", async () => {
    const { caps, scripts, tools } = fakeCaps({ startOut: "QT_DIRTY changes=3\n" });
    const err = await createClaudeLocalAdapter(caps)
      .start(ctx, "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubRequestError);
    expect((err as HubRequestError).code).toBe("needs_input");
    expect((err as HubRequestError).message).toContain("3 件");
    expect(scripts.some((s) => s.includes("grep -o"))).toBe(false);
    expect(tools).not.toContain("mcp__claude-code-remote__send_message");
  });

  it("start は起動ログに URL が出なければ、作業フォルダと LaunchAgent を戻して起動ログの末尾を返す (R-38)", async () => {
    const { caps, scripts, tools } = fakeCaps({
      spawnFailure:
        "Error: This folder is already served by a terminal `claude remote-control` on this device. Stop it first.",
    });
    const err = await createClaudeLocalAdapter(caps)
      .start(ctx, "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("This folder is already served");
    const rollback = scripts.find((s) => s.includes("tail -n 5") && s.includes("branch -d")) ?? "";
    expect(rollback).toContain('bootout "gui/$(id -u)/com.void2610.qt-host-lse_0123456789abcdef"');
    expect(rollback).toContain("settings-lse_0123456789abcdef.json");
    expect(rollback).toContain('git -C "$HOME/Documents/GitHub/demo" switch "$base"');
    expect(rollback).toContain('branch -d "work/x"');
    expect(tools).not.toContain("mcp__claude-code-remote__send_message");
  });

  describe("一時的な起動の失敗のやり直し", () => {
    const ALREADY =
      "Error: This folder is already served by a terminal `claude remote-control` on this device. Stop it first.";
    const LOGIN = "You must be logged in to use Remote Control.";
    const brief = "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\nQT-PR: draft\n指示書";
    const retries = (scripts: string[]) =>
      scripts.filter((s) => s.includes(`sleep ${RETRY_DELAY_SECONDS}`));

    it("一時的な失敗のあと立てば、1回で立ったときと同じ external_ref になり、LaunchAgent を外して30秒あけて立て直す", async () => {
      const once = fakeCaps();
      const expected = await createClaudeLocalAdapter(once.caps).start(ctx, brief);
      const { caps, scripts, tools } = fakeCaps({ spawnFailures: [ALREADY, LOGIN] });
      const out = await createClaudeLocalAdapter(caps).start(ctx, brief);
      expect(out).toEqual(expected);
      const r = retries(scripts);
      expect(r).toHaveLength(2);
      expect(r[0]).toContain('bootout "gui/$(id -u)/com.void2610.qt-host-lse_0123456789abcdef"');
      expect(r[0]).toContain("qt-gui-run");
      expect(
        scripts.some(
          (s) => s.includes("tail -n 5") && s.includes("bootout") && s.includes("switch"),
        ),
      ).toBe(false);
      expect(tools.filter((t) => t.endsWith("send_message"))).toHaveLength(1);
    });

    it("やり直しても毎回一時的な失敗なら、最後の起動ログの末尾を理由に、作業フォルダと LaunchAgent を戻す", async () => {
      const { caps, scripts, tools } = fakeCaps({
        spawnFailures: Array<string>(START_RETRIES + 1).fill(ALREADY),
        spawnFailure: ALREADY,
      });
      const err = await createClaudeLocalAdapter(caps)
        .start(ctx, brief)
        .catch((e: unknown) => e);
      expect((err as Error).message).toContain("This folder is already served");
      expect(retries(scripts)).toHaveLength(START_RETRIES);
      expect(scripts.filter((s) => s.includes("grep -o"))).toHaveLength(START_RETRIES + 1);
      const rollback =
        scripts.find((s) => s.includes("tail -n 5") && s.includes("branch -d")) ?? "";
      expect(rollback).toContain('branch -d "work/x"');
      expect(tools).not.toContain("mcp__claude-code-remote__send_message");
    });

    it("一時的でない失敗はやり直さずすぐ失敗にする", async () => {
      const { caps, scripts } = fakeCaps({ spawnFailures: ["Error: something else broke"] });
      const err = await createClaudeLocalAdapter(caps)
        .start(ctx, brief)
        .catch((e: unknown) => e);
      expect((err as Error).message).toContain("something else broke");
      expect(retries(scripts)).toHaveLength(0);
      expect(scripts.filter((s) => s.includes("grep -o"))).toHaveLength(1);
    });
  });

  it("start の起動ログの待ちには、Mac 側の最大 60 秒を超える制限時間を渡す", async () => {
    const { caps } = fakeCaps();
    const inits: (Record<string, unknown> | undefined)[] = [];
    const scripts: string[] = [];
    const base = caps.processRun;
    caps.processRun = (async (argv: readonly string[], init?: Record<string, unknown>) => {
      scripts.push(argv[2] ?? "");
      inits.push(init);
      return (base as (a: readonly string[]) => Promise<unknown>)(argv);
    }) as unknown as Caps["processRun"];
    await createClaudeLocalAdapter(caps).start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書");
    const at = scripts.findIndex((s) => s.includes("grep -o"));
    expect(inits[at]).toEqual({ timeoutMs: WAIT_SESSION_URL_TIMEOUT_MS });
    expect(WAIT_SESSION_URL_TIMEOUT_MS).toBeGreaterThan(60_000);
  });

  it("start の起動ログの待ち合わせは 1 回の ssh で Mac 側がループする (FIX-29)", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef-fix\n指示書",
    );
    const waits = scripts.filter((s) => s.includes("grep -o"));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain("seq 1 30");
    expect(waits[0]).toContain("sleep 2");
  });

  it("start は QT-BRANCH の無い指示書では既定名で作る (fallback)", async () => {
    const { caps } = fakeCaps();
    const out = await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\n指示書",
    );
    expect(out.external_ref.branch).toBe("qt/tsk_0123456789abcdef-fix-the-thing");
  });

  it("status は 9.2 と同じ: COMPLETED は qt-report を検証して finished (EX-04, EX-05)", async () => {
    const { caps } = fakeCaps();
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(status.state).toBe("finished");
  });

  it("status: WORKING は working、send は send_message、cancel は interrupt_session (EX-03)", async () => {
    const { caps, tools } = fakeCaps({
      toolImpl: (t) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_WORKING" };
        return {};
      },
    });
    const adapter = createClaudeLocalAdapter(caps);
    expect((await adapter.status(ctx)).state).toBe("working");
    await adapter.send(ctx, "追加の指示");
    await adapter.cancel(ctx);
    expect(tools).toContain("mcp__claude-code-remote__send_message");
    expect(tools).toContain("mcp__claude-code-remote__interrupt_session");
  });

  it("cancel は常駐 (qt-host の LaunchAgent) を止めて plist と設定を消し、作業フォルダは触らない", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).cancel(ctx);
    const script = scripts.find((s) => s.includes("echo QT_CANCELLED")) ?? "";
    expect(script).toContain(
      `launchctl bootout "gui/$(id -u)/com.void2610.qt-host-${ctx.lease.id}"`,
    );
    expect(script).toContain(`Library/LaunchAgents/com.void2610.qt-host-${ctx.lease.id}.plist`);
    expect(script).toContain(`settings-${ctx.lease.id}.json`);
    expect(script).not.toContain("switch");
    expect(script).not.toContain("reset");
  });

  it("FIX-67: origin に同じ名前のブランチがあれば、新しく作らずその続きから始める", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef\nQT-PR: draft\n指示書",
    );
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain(
      'ls-remote --exit-code --heads origin "work/tsk_0123456789abcdef"',
    );
    expect(startScript).toContain(
      'switch -c "work/tsk_0123456789abcdef" --track "origin/work/tsk_0123456789abcdef"',
    );
    // 無ければ従来どおり base から作る
    expect(startScript).toMatch(/else\n\s*git -C "[^"]+" switch -c "work\/tsk_0123456789abcdef"\n/);
  });

  it("FIX-68: 作業中は、最新の発言の時刻を最後の動きとして返す", async () => {
    const { caps } = fakeCaps({
      toolImpl: (t) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_WORKING" };
        if (t.endsWith("list_events"))
          return {
            data: [
              { created_at: "2026-11-29T12:55:00Z", text: "古い発言" },
              { created_at: "2026-11-29T12:57:23Z", text: "テストを書いています" },
            ],
          };
        return {};
      },
    });
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(status).toEqual({
      state: "working",
      last_activity_at: "2026-11-29T12:57:23Z",
      note: "テストを書いています",
    });
  });

  it("status: WORKING は list_events を1回 (assistant と user) 引き、公開した Artifact も返す", async () => {
    const calls: Record<string, unknown>[] = [];
    const { caps } = fakeCaps({
      toolImpl: (t, input) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_WORKING" };
        if (t.endsWith("list_events")) {
          calls.push(input);
          return {
            data: [
              {
                created_at: "2026-12-02T00:01:00.000Z",
                assistant: {
                  internal_anthropic_catchall: {
                    message: {
                      role: "assistant",
                      content: [
                        {
                          type: "tool_use",
                          id: "toolu_1",
                          name: "Artifact",
                          input: { file_path: "/tmp/movie.html", title: "最新の動画" },
                        },
                      ],
                    },
                  },
                },
              },
              {
                created_at: "2026-12-02T00:01:10.000Z",
                user: {
                  internal_anthropic_catchall: {
                    message: {
                      role: "user",
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: "toolu_1",
                          content: [{ type: "text", text: "https://claude.ai/artifact/abc123" }],
                        },
                      ],
                    },
                  },
                },
              },
            ],
          };
        }
        return {};
      },
    });
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.kinds).toEqual(["assistant", "user"]);
    expect(status).toEqual({
      state: "working",
      last_activity_at: "2026-12-02T00:01:10.000Z",
      note: "Artifact: /tmp/movie.html",
      published_artifacts: [{ ref: "https://claude.ai/artifact/abc123", title: "最新の動画" }],
    });
  });

  it("status: WORKING の発言が道具の結果の上限を超えたら、assistant だけで引き直して最後の動きを返す", async () => {
    const calls: Record<string, unknown>[] = [];
    const overflow =
      "Error: result (297,789 characters across 4 lines) exceeds maximum allowed tokens. Output has been saved to /tmp/x.txt";
    const { caps } = fakeCaps({
      toolImpl: (t, input) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_WORKING" };
        if (t.endsWith("list_events")) {
          calls.push(input);
          if ((input.kinds as string[]).includes("user")) return overflow;
          return {
            data: [
              {
                created_at: "2026-12-07T13:21:11.000Z",
                assistant: {
                  internal_anthropic_catchall: {
                    message: {
                      content: [
                        {
                          type: "tool_use",
                          id: "toolu_1",
                          name: "Bash",
                          input: { command: "sleep 10", description: "書き出しを待つ" },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          };
        }
        return {};
      },
    });
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(calls.map((c) => [c.kinds, c.limit])).toEqual([
      [["assistant", "user"], 20],
      [["assistant", "user"], 5],
      [["assistant"], 20],
    ]);
    expect(status).toMatchObject({
      state: "working",
      last_activity_at: "2026-12-07T13:21:11.000Z",
      note: "Bash: 書き出しを待つ",
    });
  });

  it("status: COMPLETED は list_events を1回だけ引き、finished に公開した Artifact も返す", async () => {
    const calls: Record<string, unknown>[] = [];
    const { caps } = fakeCaps({
      toolImpl: (t, input) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" };
        if (t.endsWith("list_events")) {
          calls.push(input);
          return {
            data: [
              {
                created_at: "2026-12-02T00:01:00.000Z",
                assistant: {
                  internal_anthropic_catchall: {
                    message: {
                      role: "assistant",
                      content: [
                        {
                          type: "tool_use",
                          id: "toolu_1",
                          name: "Artifact",
                          input: { file_path: "/tmp/movie.html", title: "最新の動画" },
                        },
                      ],
                    },
                  },
                },
              },
              {
                created_at: "2026-12-02T00:01:10.000Z",
                user: {
                  internal_anthropic_catchall: {
                    message: {
                      role: "user",
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: "toolu_1",
                          content: [{ type: "text", text: "https://claude.ai/artifact/abc123" }],
                        },
                      ],
                    },
                  },
                },
              },
              {
                created_at: "2026-12-02T00:02:00.000Z",
                result: { internal_anthropic_catchall: { result: reportText } },
              },
            ],
          };
        }
        if (t.endsWith("get_pull_request"))
          return { head: { ref: "qt/tsk_0123456789abcdef-fix-the-thing" } };
        return {};
      },
    });
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(calls).toHaveLength(1);
    expect(status.state).toBe("finished");
    expect(status.state === "finished" ? status.published_artifacts : undefined).toEqual([
      { ref: "https://claude.ai/artifact/abc123", title: "最新の動画" },
    ]);
  });

  it("status: COMPLETED の list_events が道具の結果の上限を超えたら、本文と Artifact を分けて読み直す", async () => {
    const calls: Record<string, unknown>[] = [];
    const overflow =
      "Error: result (297,789 characters across 4 lines) exceeds maximum allowed tokens. Output has been saved to /tmp/x.txt";
    const { caps } = fakeCaps({
      toolImpl: (t, input) => {
        if (t.endsWith("get_session")) return { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" };
        if (t.endsWith("list_events")) {
          calls.push(input);
          const kinds = input.kinds as string[];
          if (kinds.includes("result") && kinds.length > 1) return overflow;
          if (kinds.includes("result")) {
            return {
              data: [
                {
                  created_at: "2026-12-02T00:02:00.000Z",
                  result: { internal_anthropic_catchall: { result: reportText } },
                },
              ],
            };
          }
          if (input.limit === 30) return overflow;
          return {
            data: [
              {
                created_at: "2026-12-02T00:01:00.000Z",
                assistant: {
                  internal_anthropic_catchall: {
                    message: {
                      content: [
                        {
                          type: "tool_use",
                          id: "toolu_1",
                          name: "Artifact",
                          input: { title: "報告" },
                        },
                      ],
                    },
                  },
                },
              },
              {
                created_at: "2026-12-02T00:01:10.000Z",
                user: {
                  internal_anthropic_catchall: {
                    message: {
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: "toolu_1",
                          content: [{ type: "text", text: "https://claude.ai/artifact/abc123" }],
                        },
                      ],
                    },
                  },
                },
              },
            ],
          };
        }
        if (t.endsWith("get_pull_request"))
          return { head: { ref: "qt/tsk_0123456789abcdef-fix-the-thing" } };
        return {};
      },
    });
    const status = await createClaudeLocalAdapter(caps).status(ctx);
    expect(status.state).toBe("finished");
    expect(status.state === "finished" ? status.published_artifacts : undefined).toEqual([
      { ref: "https://claude.ai/artifact/abc123", title: "報告" },
    ]);
    expect(calls.map((c) => [(c.kinds as string[]).join(","), c.limit])).toEqual([
      ["result,assistant,user", 100],
      ["result", 100],
      ["assistant,user", 30],
      ["assistant,user", 10],
    ]);
  });

  it("FIX-64: close は base に戻したあとサブモジュールも戻す", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).close(ctx);
    const closeScript = scripts.find((s) => s.includes("echo QT_CLOSED")) ?? "";
    const switchAt = closeScript.indexOf('switch "$base"');
    const submoduleAt = closeScript.indexOf("submodule update --init --recursive");
    expect(submoduleAt).toBeGreaterThan(switchAt);
  });

  it("FIX-64: セッションの無い lease (起動に失敗した) も close と cancel で片付けられる", async () => {
    const noSession = {
      ...ctx,
      lease: { ...ctx.lease, external_ref: { host_label: ctx.lease.external_ref?.host_label } },
    } as typeof ctx;
    const { caps, scripts, tools } = fakeCaps();
    const adapter = createClaudeLocalAdapter(caps);
    await adapter.cancel(noSession);
    await adapter.close(noSession);
    expect(tools).not.toContain("mcp__claude-code-remote__interrupt_session");
    expect(tools).not.toContain("mcp__claude-code-remote__archive_session");
    const closeScript = scripts.find((s) => s.includes("echo QT_CLOSED")) ?? "";
    expect(closeScript).toContain("bootout");
    expect(closeScript).not.toContain("bridge-pointer.json");
  });

  it("FIX-64: start は同じフォルダの remote-control が空くまで待ち、空かなければ起動しない", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(
      ctx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef-fix\nQT-PR: draft\n指示書",
    );
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain(REMOTE_CONTROL_PIDS_SHELL);
    expect(startScript).toContain('= "/Users/user/Documents/GitHub/demo"');
    // 待ちは branch を切り替える前
    expect(startScript.indexOf("QT_FOLDER_BUSY")).toBeLessThan(startScript.indexOf("switch"));
    const busy = fakeCaps({ startOut: "QT_FOLDER_BUSY\n" });
    await expect(
      createClaudeLocalAdapter(busy.caps).start(
        ctx,
        "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef-fix\nQT-PR: draft\n指示書",
      ),
    ).rejects.toThrow(/別の claude remote-control/);
  });

  it("close は汚れていなければアーカイブし、LaunchAgent を片付けて base に戻す。フォルダは消さない (9.3)", async () => {
    const { caps, scripts, tools } = fakeCaps();
    await createClaudeLocalAdapter(caps).close(ctx);
    // セッションのアーカイブは後片付けの段 (claude-session) が行う
    expect(tools).not.toContain("mcp__claude-code-remote__archive_session");
    const closeScript = scripts.find((s) => s.includes("echo QT_CLOSED")) ?? "";
    expect(closeScript).toContain("bootout");
    expect(closeScript).not.toContain("worktree");
    expect(closeScript).not.toContain("rm -rf");
    // フォルダの信頼は残す
    expect(closeScript).not.toContain("qt_untrust.py");
    expect(closeScript).toContain('git -C "$HOME/Documents/GitHub/demo" switch "$base"');
    // このセッションを指す記録だけを退避する (F-09)
    expect(closeScript).toContain(
      `grep -q "${SESSION_ID}" "$HOME/.claude/projects/-Users-user-Documents-GitHub-demo/bridge-pointer.json"`,
    );
    // FIX-30: settings を消し、作業ブランチを git branch -d で消す
    expect(closeScript).toContain("settings-lse_0123456789abcdef.json");
    expect(closeScript).toContain('branch -d "qt/tsk_0123456789abcdef-fix-the-thing"');
  });

  it("FIX-26: QT-PR が none (direct) では base を pull --ff-only するだけで、ブランチは作らない", async () => {
    const directCtx: LeaseWithContext = {
      ...ctx,
      project: {
        id: "demo",
        repo: "https://github.com/void2610/demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      },
    };
    const { caps, scripts } = fakeCaps();
    const out = await createClaudeLocalAdapter(caps).start(
      directCtx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: main\nQT-PR: none\n指示書",
    );
    expect(out.external_ref.branch).toBe("main");
    expect(out.external_ref.branch_created).toBe(false);
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain('base="main"');
    expect(startScript).toContain('git -C "$HOME/Documents/GitHub/demo" switch "main"');
    expect(startScript).toContain('git -C "$HOME/Documents/GitHub/demo" pull --ff-only');
    // 親の pull で submodule の指す版が進んでも、作業フォルダを記録どおりにそろえる
    expect(startScript).toContain(
      'pull --ff-only && { git -C "$HOME/Documents/GitHub/demo" submodule update --init --recursive || true; }',
    );
    expect(startScript).not.toContain("switch -c");
  });

  it("QT-PR が none でも QT-BRANCH が base でなければ、作業の枝を作る", async () => {
    const directCtx: LeaseWithContext = {
      ...ctx,
      project: {
        id: "demo",
        repo: "https://github.com/void2610/demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      },
    };
    const { caps, scripts } = fakeCaps();
    const out = await createClaudeLocalAdapter(caps).start(
      directCtx,
      "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\nQT-BRANCH: work/tsk_0123456789abcdef\nQT-PR: none\n指示書",
    );
    expect(out.external_ref.branch).toBe("work/tsk_0123456789abcdef");
    expect(out.external_ref.branch_created).toBe(true);
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain('switch -c "work/tsk_0123456789abcdef"');
  });

  it("FIX-26: close は branch_created: false のとき作業ブランチを消さない", async () => {
    const directCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: {
          ...ctx.lease.external_ref,
          branch: "main",
          branch_created: false,
        },
      },
    };
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).close(directCtx);
    const closeScript = scripts.find((s) => s.includes("echo QT_CLOSED")) ?? "";
    expect(closeScript).toContain("bootout");
    expect(closeScript).not.toContain("switch");
    expect(closeScript).not.toContain("branch -d");
  });

  it("一体のプロセスの片付けは後片付けの段に任せ、close 自身は ps を読まない", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).close(ctx);
    expect(scripts).not.toContain(COMPANION_SCAN_SCRIPT);
    expect(scripts.some((s) => s.includes("echo QT_CLOSED"))).toBe(true);
  });

  it("未 push の変更があれば、閉じない理由を件数つきで返す (9.3)", async () => {
    const { caps } = fakeCaps({ dirty: "dirty=2 unpushed=1\n" });
    expect(await unpushedWorkRefusal(caps, ctx)).toContain(
      "未コミットの変更 2 件、未 push のコミット 1 件",
    );
    expect(await unpushedWorkRefusal(fakeCaps().caps, ctx)).toBeNull();
  });

  it("FIX-32 (5): Conductor 自身の Mac (QT_RELAY_HOST=mac-a) では start も close も ssh を使わない", async () => {
    const { caps, commands } = fakeCaps({
      selfHost: { relayHost: "mac-a", hostname: "mac-a-server" },
    });
    const adapter = createClaudeLocalAdapter(caps);
    await adapter.start(ctx, "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: work/x\n指示書");
    await adapter.close(ctx);
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.every((c) => c === "/bin/sh -c")).toBe(true);
  });

  it("FIX-32 (5): 別の Mac (mac-b) で動く Conductor からは従来どおり ssh mac-a", async () => {
    const { caps, commands } = fakeCaps({
      selfHost: { relayHost: "mac-b", hostname: "Macintosh" },
    });
    await createClaudeLocalAdapter(caps).start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書");
    expect(commands.every((c) => c === "ssh mac-a")).toBe(true);
  });

  it("FIX-32 (5): ローカルでの失敗はローカルと分かる文面で返す", async () => {
    const { caps } = fakeCaps({ selfHost: { relayHost: "mac-a", hostname: "mac-a-server" } });
    caps.processRun = (async () => ({
      exitCode: 3,
      stdout: "",
      stderr: "boom",
    })) as unknown as Caps["processRun"];
    await expect(createClaudeLocalAdapter(caps).start(ctx, "指示書")).rejects.toThrow(
      "ローカル (mac-a) で失敗しました (exit 3): boom",
    );
  });

  describe("FIX-36: ~/Documents/GitHub の外のプロジェクト", () => {
    const localCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { ...ctx.lease.external_ref, workdir: "/Users/user/Projects/UltraRealFPS" },
      },
      project: {
        id: "ultra",
        repo: null,
        config: {
          local: { host: "mac-a", path: "/Users/user/Projects/UltraRealFPS" },
          branch_policy: { mode: "direct", base: "main" },
        },
      },
    };

    it("local.path を作業フォルダにし、repo が無くても起動できる", async () => {
      const { caps, scripts } = fakeCaps();
      const out = await createClaudeLocalAdapter(caps).start(
        localCtx,
        "QT-LEASE: lse_0123456789abcdef\nQT-BRANCH: main\nQT-PR: none\n指示書",
      );
      expect(localPaths(localCtx).repoDir).toBe("/Users/user/Projects/UltraRealFPS");
      expect(out.external_ref.workdir).toBe("/Users/user/Projects/UltraRealFPS");
      const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
      expect(startScript).toContain('--workdir "/Users/user/Projects/UltraRealFPS"');
      expect(startScript).not.toContain("Documents/GitHub");
    });

    it("start は remote が無ければ pull を飛ばす (remote の有無を Mac 側で見る)", async () => {
      const { caps, scripts } = fakeCaps();
      await createClaudeLocalAdapter(caps).start(
        localCtx,
        "QT-LEASE: lse_0123456789abcdef\n指示書",
      );
      const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
      expect(startScript).toContain(
        'if [ -n "$(git -C "/Users/user/Projects/UltraRealFPS" remote)" ]; then git -C "/Users/user/Projects/UltraRealFPS" pull --ff-only && { git -C "/Users/user/Projects/UltraRealFPS" submodule update --init --recursive || true; }; fi',
      );
      expect(startScript).not.toMatch(/^git .* pull --ff-only$/m);
    });

    it("local.host と実行先の host が違えば、起動せずエラーで止める", async () => {
      const { caps, scripts } = fakeCaps();
      const other: LeaseWithContext = {
        ...localCtx,
        project: {
          ...localCtx.project,
          config: { ...PROJECT_CONFIG, local: { host: "mac-b", path: "/x/y" } },
        },
      };
      await expect(createClaudeLocalAdapter(caps).start(other, "指示書")).rejects.toThrow(
        "このプロジェクトは mac-b でしか動かせません",
      );
      expect(scripts).toHaveLength(0);
    });

    it("local が実行先ごとの配列なら、実行先の host に合う置き場で起動する", async () => {
      const { caps, scripts } = fakeCaps();
      const multi: LeaseWithContext = {
        ...localCtx,
        executor: {
          ...localCtx.executor,
          config: { ...localCtx.executor.config, ssh_host: "win-a" },
        },
        project: {
          ...localCtx.project,
          config: {
            ...PROJECT_CONFIG,
            local: [
              { host: "mac-a", path: "~/nix-config" },
              { host: "win-a", path: "/mnt/c/Users/user/Documents/GitHub/nix-config" },
            ],
          },
        },
      };
      await createClaudeLocalAdapter(caps).start(multi, "QT-LEASE: lse_0123456789abcdef\n指示書");
      expect(localPaths(multi).repoDir).toBe("/mnt/c/Users/user/Documents/GitHub/nix-config");
      const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
      expect(startScript).toContain('--workdir "/mnt/c/Users/user/Documents/GitHub/nix-config"');
    });

    it("local の配列のどの host にも合わなければ、扱える host を挙げて止める", async () => {
      const { caps, scripts } = fakeCaps();
      const other: LeaseWithContext = {
        ...localCtx,
        project: {
          ...localCtx.project,
          config: {
            ...PROJECT_CONFIG,
            local: [
              { host: "mac-b", path: "/x/y" },
              { host: "win-a", path: "/z" },
            ],
          },
        },
      };
      await expect(createClaudeLocalAdapter(caps).start(other, "指示書")).rejects.toThrow(
        "このプロジェクトは mac-b・win-a でしか動かせません",
      );
      expect(scripts).toHaveLength(0);
    });

    it("未 push の判定は remote が無ければ 0 として数える", async () => {
      const { caps, scripts } = fakeCaps();
      await unpushedWorkRefusal(caps, localCtx);
      const check = scripts.find((s) => s.includes("status --porcelain")) ?? "";
      expect(check).toContain('if [ -n "$(git -C "/Users/user/Projects/UltraRealFPS" remote)" ]');
      expect(check).toContain("else unpushed=0; fi");
    });

    function reportWith(artifacts: unknown[], pr?: string): string {
      return [
        "```qt-report",
        JSON.stringify({
          lease_id: "lse_0123456789abcdef",
          task_id: "tsk_0123456789abcdef",
          status: "done",
          summary: "実装しました",
          ...(pr ? { pr } : {}),
          questions: [],
          artifacts,
        }),
        "```",
      ].join("\n");
    }

    it("status は repo が無ければ GitHub を見ず、コミットが作業フォルダに実在すれば finished", async () => {
      const text = reportWith([{ kind: "commit", ref: "abc1234" }]);
      const { caps, scripts, tools } = fakeCaps({
        toolImpl: (t) =>
          t.endsWith("get_session")
            ? { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" }
            : t.endsWith("list_events")
              ? [{ text }]
              : {},
      });
      const status = await createClaudeLocalAdapter(caps).status(localCtx);
      expect(status.state).toBe("finished");
      expect(scripts).toContain(
        'git -C "/Users/user/Projects/UltraRealFPS" cat-file -e "abc1234^{commit}"',
      );
      expect(tools.some((t) => t.includes("github"))).toBe(false);
    });

    it("status は Diversion のコミットの URL を git で引かずに通し、形の違う参照は断る", async () => {
      const dv = "https://app.diversion.dev/repo/dv.repo.0123abcd-4567/commit/dv.commit.135/view";
      const run = async (ref: string) => {
        const text = reportWith([{ kind: "commit", ref }]);
        const { caps, scripts } = fakeCaps({
          toolImpl: (t) =>
            t.endsWith("get_session")
              ? { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" }
              : t.endsWith("list_events")
                ? [{ text }]
                : {},
        });
        return { status: await createClaudeLocalAdapter(caps).status(localCtx), scripts };
      };
      const ok = await run(dv);
      expect(ok.status.state).toBe("finished");
      expect(ok.scripts.some((c) => c.includes("cat-file"))).toBe(false);
      const bad = await run("https://app.diversion.dev/repo/dv.repo.0123abcd-4567/files");
      expect(bad.status.state).toBe("needs_input");
    });

    it("status は作業フォルダに無いコミットと、repo の無いプロジェクトの PR を needs_input にする", async () => {
      const text = reportWith([{ kind: "commit", ref: "abc1234" }], "void2610/x#1");
      const { caps } = fakeCaps({
        toolImpl: (t) =>
          t.endsWith("get_session")
            ? { status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" }
            : t.endsWith("list_events")
              ? [{ text }]
              : {},
      });
      const base = caps.processRun;
      caps.processRun = (async (argv: readonly string[]) =>
        (argv[2] ?? "").includes("cat-file")
          ? { exitCode: 128, stdout: "", stderr: "fatal" }
          : (base as (a: readonly string[]) => Promise<unknown>)(
              argv,
            )) as unknown as Caps["processRun"];
      const status = await createClaudeLocalAdapter(caps).status(localCtx);
      expect(status.state).toBe("needs_input");
      const questions = status.state === "needs_input" ? status.questions.join("\n") : "";
      expect(questions).toContain("見つかりません");
      expect(questions).toContain("PR");
    });
  });

  it("registry に claude-local が登録されている (EX-07)", () => {
    const { caps } = fakeCaps();
    expect(createAdapter(caps, "claude-local")?.kind).toBe("claude-local");
  });
});

describe("いまの作業の1行 (list_events の実際の形)", () => {
  const assistant = (at: string, content: unknown[]) => ({
    created_at: at,
    assistant: { internal_anthropic_catchall: { message: { role: "assistant", content } } },
  });
  const toolResult = (at: string) => ({
    created_at: at,
    user: { internal_anthropic_catchall: { message: { content: [{ type: "tool_result" }] } } },
  });

  it("道具の呼び出しが続いても、さかのぼって Worker が書いた説明の文を返す", () => {
    const out = latestEventActivity({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          { type: "text", text: "幽霊までの秒数を短くします。" },
        ]),
        assistant("2026-12-02T00:02:00.000Z", [
          { type: "tool_use", name: "Bash", input: { command: "grep -n opening x.cs" } },
        ]),
        toolResult("2026-12-02T00:02:30.000Z"),
      ],
    });
    expect(out).toEqual({ at: "2026-12-02T00:02:30.000Z", text: "幽霊までの秒数を短くします。" });
  });

  it("説明の文が無ければ、最新の道具の呼び出しを「名前: 説明」で返す", () => {
    const out = latestEventActivity({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          { type: "tool_use", name: "Read", input: { file_path: "/a.cs" } },
        ]),
        assistant("2026-12-02T00:02:00.000Z", [
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "pnpm test", description: "テストを走らせる" },
          },
        ]),
      ],
    });
    expect(out).toEqual({ at: "2026-12-02T00:02:00.000Z", text: "Bash: テストを走らせる" });
  });

  it("発言が無ければ空を返す", () => {
    expect(latestEventActivity({ data: [] })).toEqual({});
  });

  it("user の tool_result が増えても、最新の発言の1行は変わらない", () => {
    const out = latestEventActivity({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [{ type: "text", text: "動画を載せました。" }]),
        assistant("2026-12-02T00:02:00.000Z", [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Artifact",
            input: { file_path: "/tmp/movie.html", title: "最新の動画" },
          },
        ]),
        {
          created_at: "2026-12-02T00:02:30.000Z",
          user: {
            internal_anthropic_catchall: {
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "toolu_1",
                    content: [{ type: "text", text: "https://claude.ai/artifact/abc123" }],
                  },
                ],
              },
            },
          },
        },
      ],
    });
    expect(out).toEqual({ at: "2026-12-02T00:02:30.000Z", text: "動画を載せました。" });
  });
});

describe("公開した Artifact の拾い方 (list_events の実際の形)", () => {
  const assistant = (at: string, content: unknown[]) => ({
    created_at: at,
    assistant: { internal_anthropic_catchall: { message: { role: "assistant", content } } },
  });
  const userResult = (at: string, toolUseId: string, text: string) => ({
    created_at: at,
    user: {
      internal_anthropic_catchall: {
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text }] },
          ],
        },
      },
    },
  });
  const artifactUse = (id: string, input: Record<string, unknown>) => ({
    type: "tool_use",
    id,
    name: "Artifact",
    input,
  });

  it("公開の tool_use と tool_result の組から URL と題を取る", () => {
    const out = publishedArtifacts({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          artifactUse("toolu_1", { file_path: "/tmp/movie.html", title: "最新の動画" }),
        ]),
        userResult(
          "2026-12-02T00:01:10.000Z",
          "toolu_1",
          "Published: https://claude.ai/artifact/abc123 (version 1)",
        ),
      ],
    });
    expect(out).toEqual([{ ref: "https://claude.ai/artifact/abc123", title: "最新の動画" }]);
  });

  it("更新 (同じ URL への publish) は1つにまとめる", () => {
    const out = publishedArtifacts({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          artifactUse("toolu_1", { file_path: "/tmp/movie.html" }),
        ]),
        userResult("2026-12-02T00:01:10.000Z", "toolu_1", "https://claude.ai/artifact/abc123"),
        assistant("2026-12-02T00:02:00.000Z", [
          artifactUse("toolu_2", {
            action: "publish",
            url: "https://claude.ai/artifact/abc123",
            file_path: "/tmp/movie.html",
            title: "最新の動画",
          }),
        ]),
        userResult("2026-12-02T00:02:10.000Z", "toolu_2", "https://claude.ai/artifact/abc123"),
      ],
    });
    expect(out).toEqual([{ ref: "https://claude.ai/artifact/abc123", title: "最新の動画" }]);
  });

  it("本文で URL に触れただけの発言は拾わない", () => {
    const out = publishedArtifacts({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          { type: "text", text: "前の版は https://claude.ai/artifact/abc123 です" },
        ]),
      ],
    });
    expect(out).toEqual([]);
  });

  it("別のツールの結果に URL があっても拾わない", () => {
    const out = publishedArtifacts({
      data: [
        assistant("2026-12-02T00:01:00.000Z", [
          { type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "cat link.txt" } },
        ]),
        userResult("2026-12-02T00:01:10.000Z", "toolu_9", "https://claude.ai/artifact/abc123"),
        assistant("2026-12-02T00:02:00.000Z", [
          artifactUse("toolu_10", { action: "read", url: "https://claude.ai/artifact/xyz789" }),
        ]),
        userResult("2026-12-02T00:02:10.000Z", "toolu_10", "https://claude.ai/artifact/xyz789"),
      ],
    });
    expect(out).toEqual([]);
  });
});

describe("Linux の実行先 (win-a の WSL)", () => {
  const winA: LeaseWithContext = {
    ...ctx,
    lease: { ...ctx.lease, external_ref: {} },
    executor: {
      ...ctx.executor,
      capabilities: ["out:artifact"],
      config: {
        ...EXECUTOR_CONFIG["claude-local"],
        ssh_host: "win-a",
        platform: "linux",
        repo_root: "/mnt/c/Users/user/Documents/GitHub",
      },
    },
  };

  it("作業フォルダは repo_root の下で、常駐は systemd --user で立てる", async () => {
    const { caps, scripts } = fakeCaps();
    await createClaudeLocalAdapter(caps).start(winA, "QT-LEASE: lse_0123456789abcdef\n指示書");
    const start = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(start).toContain('git -C "/mnt/c/Users/user/Documents/GitHub/demo"');
    expect(start).toContain(
      'systemd-run --user --quiet --collect --unit="com.void2610.qt-host-lse_0123456789abcdef"',
    );
    expect(start).toContain('--working-directory="/mnt/c/Users/user/Documents/GitHub/demo"');
    expect(start).toContain("exec claude remote-control --spawn session");
    expect(start).not.toContain("launchctl");
    expect(start).not.toContain("Library/LaunchAgents");
    expect(start).not.toContain("qt-gui-run");
    // 作業フォルダを使っている remote-control を /proc から読める
    expect(start).toContain('readlink "/proc/$pid/cwd"');
  });

  it("止めるときと閉じるときは systemctl --user で常駐を止める", async () => {
    const { caps, scripts } = fakeCaps();
    const adapter = createClaudeLocalAdapter(caps);
    await adapter.cancel(winA);
    await adapter.close(winA);
    const cancel = scripts.find((s) => s.includes("echo QT_CANCELLED")) ?? "";
    const close = scripts.find((s) => s.includes("echo QT_CLOSED")) ?? "";
    for (const s of [cancel, close]) {
      expect(s).toContain(
        'systemctl --user stop "com.void2610.qt-host-lse_0123456789abcdef.service"',
      );
      expect(s).not.toContain("launchctl");
    }
  });

  it("Mac の Unity の枠の段は win-a に当てず、未 push の確かめと一体プロセスの段は当てる", () => {
    const names = LIFECYCLE_STEPS.filter((s) => s.appliesTo(winA)).map((s) => s.name);
    expect(names).toEqual([
      "served-folder",
      "leftover-work",
      "worker-plugin",
      "symptom-acceptance",
      "unpushed-work",
      "claude-session",
      "companion-processes",
      "progress-artifact",
      "recording",
    ]);
  });
});

describe("claude-local の config に既定を補わない", () => {
  it("branch_policy が無ければ origin/HEAD や main を推し量らず、何も走らせずに誤りにする", async () => {
    const { caps, scripts } = fakeCaps();
    const noPolicy: LeaseWithContext = { ...ctx, project: { ...ctx.project, config: {} } };
    await expect(
      createClaudeLocalAdapter(caps).start(noPolicy, "QT-LEASE: lse_0123456789abcdef\n指示書"),
    ).rejects.toThrow("config.branch_policy が無いか形が違う");
    expect(scripts.some((s) => s.includes("echo QT_STARTED"))).toBe(false);
  });

  it("start の base は branch_policy の base そのもので、origin/HEAD を引かない", async () => {
    const { caps, scripts } = fakeCaps();
    const develop: LeaseWithContext = {
      ...ctx,
      project: { ...ctx.project, config: { branch_policy: { mode: "pr", base: "develop" } } },
    };
    await createClaudeLocalAdapter(caps).start(develop, "QT-LEASE: lse_0123456789abcdef\n指示書");
    const startScript = scripts.find((s) => s.includes("echo QT_STARTED")) ?? "";
    expect(startScript).toContain('base="develop"');
    expect(startScript).not.toContain("origin/HEAD");
  });

  it("repo_root が無ければ作業フォルダを ~/Documents/GitHub と推し量らず誤りにする", () => {
    const { repo_root: _omit, ...config } = ctx.executor.config;
    expect(() => localPaths({ ...ctx, executor: { ...ctx.executor, config } })).toThrow(
      "config.repo_root がありません",
    );
  });

  it("platform が無い・知らない値なら Mac と推し量らず誤りにする", () => {
    expect(hostPlatformOf({ platform: "darwin" })).toBe("darwin");
    expect(hostPlatformOf({ platform: "linux" })).toBe("linux");
    expect(() => hostPlatformOf({})).toThrow("config.platform が無いか知らない値");
    expect(() => hostPlatformOf({ platform: "win32" })).toThrow("config.platform");
  });
});

describe("実行先に届かないとき (win-a の WSL が落ちた)", () => {
  const downSession = {
    status_bucket: "SESSION_STATUS_BUCKET_REVIEW_READY",
    connection_status: "disconnected",
    external_metadata: { last_init_error: { error_kind: "computer_unreachable" } },
  };
  const statusWith = (session: Record<string, unknown>, events: unknown) =>
    createClaudeLocalAdapter(
      fakeCaps({
        toolImpl: (t: string) => {
          if (t.endsWith("get_session")) return session;
          if (t.endsWith("list_events")) return events;
          return {};
        },
      }).caps,
    ).status(ctx);

  it("最後の応答が空でも本文が読めないとは言わず、届かないことと実行先の名前を返す", async () => {
    const out = await statusWith(downSession, []);
    expect(out).toEqual({ state: "failed", reason: unreachableMessage("mac-a") });
    expect(JSON.stringify(out)).toContain("実行先 mac-a に届かず");
    expect(JSON.stringify(out)).not.toContain(UNREADABLE_RESPONSE_MESSAGE);
  });

  it("disconnected だけでも、報告の無い応答は届かないとして返し、催促の文にしない", async () => {
    const out = await statusWith(
      { status_bucket: "SESSION_STATUS_BUCKET_REVIEW_READY", connection_status: "disconnected" },
      [{ text: "途中まで進めました" }],
    );
    expect(out).toEqual({ state: "failed", reason: unreachableMessage("mac-a") });
  });

  it("報告を書き終えてから落ちたなら、報告をそのまま受け取る", async () => {
    expect((await statusWith(downSession, [{ text: reportText }])).state).toBe("finished");
  });

  it("接続が保たれていて最後の応答が空なら、今までどおり本文が読めないと返す", async () => {
    const out = await statusWith(
      { status_bucket: "SESSION_STATUS_BUCKET_REVIEW_READY", connection_status: "connected" },
      [],
    );
    expect(out).toEqual({ state: "needs_input", questions: [UNREADABLE_RESPONSE_MESSAGE] });
  });
});

describe("道具の許可の求めで止まったとき", () => {
  const blocked = {
    status_bucket: "SESSION_STATUS_BUCKET_BLOCKED",
    connection_status: "connected",
    post_turn_summary: {
      status_category: "need_input",
      status_detail: "Waiting on permission: Bash",
    },
  };
  const permissionRequest = {
    created_at: "2026-12-06T05:22:26.641Z",
    control_request: {
      internal_anthropic_catchall: {
        request: {
          subtype: "can_use_tool",
          display_name: "Bash",
          tool_name: "Bash",
          decision_reason:
            "Dangerous rm operation on possibly-empty variable path: $SS/*.png in `rm -f $SS/*.png`",
          decision_reason_type: "safetyCheck",
        },
      },
    },
  };

  it("前のターンの応答ではなく、許可の求めの理由を返す", async () => {
    const asked: Record<string, unknown>[] = [];
    const out = await createClaudeLocalAdapter(
      fakeCaps({
        toolImpl: (t: string, input?: Record<string, unknown>) => {
          if (t.endsWith("get_session")) return blocked;
          if (t.endsWith("list_events")) {
            asked.push(input ?? {});
            return { data: [permissionRequest] };
          }
          return {};
        },
      }).caps,
    ).status(ctx);
    expect(out.state).toBe("needs_input");
    const questions = out.state === "needs_input" ? out.questions.join("\n") : "";
    expect(questions).toContain("Bash の許可の求めで止まっています");
    expect(questions).toContain("Dangerous rm operation on possibly-empty variable path");
    expect(asked[0]?.kinds).toEqual(["control_request"]);
  });

  it("許可の求めが読めなくても、許可待ちで止まったことは返す", async () => {
    const out = await createClaudeLocalAdapter(
      fakeCaps({
        toolImpl: (t: string) => (t.endsWith("get_session") ? blocked : { data: [] }),
      }).caps,
    ).status(ctx);
    expect(out).toEqual({
      state: "needs_input",
      questions: [
        "道具の許可の求めで止まっています。誰も答えないので、中断して書き直させてください",
      ],
    });
  });
});
