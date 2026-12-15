// quartetto-worker を user スコープに入れず、台の置き場から --plugin-dir で渡す段
// (docs/design/worker-lifecycle.md の8節)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeApiSpec } from "../src/adapters/claude-api.js";
import type { Caps } from "../src/caps.js";
import { runExecTool } from "../src/exec-tools.js";
import { state } from "../src/state.js";
import { emptyWakeQueue } from "../src/wake-queue.js";
import { parseWorkerPlugin, workerPluginNote, workerPluginScript } from "../src/worker-plugin.js";
import { AGENT_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const LEASE = "lse_bbbbbbbbbbbbbbbb";
const PLUGIN_DIR =
  "/home/user/.local/share/quartetto/worker-plugin/abc1234/plugins/quartetto-worker";

describe("worker-plugin のスクリプト", () => {
  let dir: string;
  let home: string;
  let origin: string;
  let head: string;

  // 元になるリポジトリ (main に plugins/quartetto-worker) と、偽の claude を置いた HOME を作る
  function setup(opts: { pluginDirArg?: boolean } = {}) {
    dir = mkdtempSync(join(tmpdir(), "qt-wp-"));
    home = join(dir, "home");
    origin = join(dir, "origin");
    const bin = join(dir, "bin");
    mkdirSync(join(origin, "plugins/quartetto-worker/.claude-plugin"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(origin, "plugins/quartetto-worker/.claude-plugin/plugin.json"),
      JSON.stringify({ name: "quartetto-worker", version: "0.1.0" }),
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", origin, ...args])
        .toString()
        .trim();
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
    head = git("rev-parse", "HEAD");
    writeFileSync(
      join(bin, "claude"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${dir}/calls"`,
        opts.pluginDirArg === false
          ? 'echo "Usage: claude [options]"'
          : 'echo "  --plugin-dir <path>  Load a plugin"',
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    return { bin };
  }

  function run(env: { bin: string }, repoUrl: string = origin, source?: string) {
    const out = execFileSync("/bin/sh", ["-c", workerPluginScript(repoUrl)], {
      env: {
        ...process.env,
        QT_WORKER_CHECKOUT: source,
        QT_WORKER_ORIGIN: repoUrl,
        PATH: `${env.bin}:${process.env.PATH}`,
        HOME: home,
      },
    }).toString();
    let calls = "";
    try {
      calls = readFileSync(join(dir, "calls"), "utf8");
    } catch {}
    return { outcome: parseWorkerPlugin(out), calls, out };
  }

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("置き場が無ければ clone してコミットごとの置き場へ写し、user スコープに書かない", () => {
    const { outcome, calls } = run(setup());
    const placed = join(
      home,
      ".local/share/quartetto/worker-plugin",
      head,
      "plugins/quartetto-worker",
    );
    expect(outcome).toEqual({ kind: "ready", dir: placed, sha: head, placed: true });
    expect(existsSync(join(placed, ".claude-plugin/plugin.json"))).toBe(true);
    // ~/.claude (user スコープの設定とプラグイン) には何も書かない
    expect(existsSync(join(home, ".claude"))).toBe(false);
    expect(calls).not.toContain("plugin install");
    expect(calls).not.toContain("--scope");
    expect(workerPluginScript()).not.toContain("--scope user");
    expect(workerPluginScript()).not.toContain(".claude/plugins");
  });

  it("同じ版なら置き直さず、新しいコミットでは別の置き場に置く", () => {
    const env = setup();
    const first = run(env);
    if (first.outcome.kind !== "ready") throw new Error("置き場を用意できなかった");
    const again = run(env);
    expect(again.outcome).toEqual({
      kind: "ready",
      dir: first.outcome.dir,
      sha: head,
      placed: false,
    });
    expect(workerPluginNote(again.outcome)).toBeNull();

    writeFileSync(join(origin, "plugins/quartetto-worker/note.txt"), "y");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", origin, ...args])
        .toString()
        .trim();
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "y");
    const nextHead = git("rev-parse", "HEAD");
    const next = run(env);
    expect(next.outcome).toEqual({
      kind: "ready",
      dir: join(home, ".local/share/quartetto/worker-plugin", nextHead, "plugins/quartetto-worker"),
      sha: nextHead,
      placed: true,
    });
    // 前の置き場は残る (動いている Worker が読んでいるかもしれない)
    expect(existsSync(join(first.outcome.dir, ".claude-plugin/plugin.json"))).toBe(true);
  });

  it("起動元を使えるときは通信せず、作業中のブランチも未コミットの編集も含めない", () => {
    const env = setup();
    const file = "plugins/quartetto-worker/.claude-plugin/plugin.json";
    execFileSync("git", ["-C", origin, "switch", "-q", "-c", "work"]);
    writeFileSync(join(origin, file), "work");
    execFileSync("git", [
      "-C",
      origin,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qam",
      "work",
    ]);
    writeFileSync(join(origin, file), "local");
    const { outcome } = run(env, join(dir, "not-a-remote"), origin);
    expect(outcome).toMatchObject({ kind: "ready", sha: head });
    expect(
      JSON.parse(
        readFileSync(join(home, ".local/share/quartetto/worker-plugin", head, file), "utf8"),
      ).name,
    ).toBe("quartetto-worker");
    expect(readFileSync(join(origin, file), "utf8")).toBe("local");
    expect(existsSync(join(home, ".local/share/quartetto/worker-plugin/repo"))).toBe(false);
  });

  it("取得元の違う作業コピーを再利用しない", () => {
    const env = setup();
    expect(run(env).outcome.kind).toBe("ready");
    expect(run(env, join(dir, "other-repo")).outcome).toMatchObject({
      kind: "failed",
      why: expect.stringContaining("取得元"),
    });
  });

  it("更新に失敗したら前に置いた版を渡し、その旨を出す", () => {
    const env = setup();
    const first = run(env);
    if (first.outcome.kind !== "ready") throw new Error("置き場を用意できなかった");
    rmSync(origin, { recursive: true, force: true });
    const { outcome } = run(env);
    expect(outcome.kind).toBe("stale");
    if (outcome.kind === "stale") {
      expect(outcome.dir).toBe(first.outcome.dir);
      expect(outcome.sha).toBe(head);
    }
    expect(workerPluginNote(outcome)).toContain("前に置いた");
  });

  it("置き場を置けなければ失敗を返し、ガードが効かないことを出す", () => {
    const env = setup();
    const { outcome } = run(env, join(dir, "no-such-repo"));
    expect(outcome.kind).toBe("failed");
    expect(workerPluginNote(outcome)).toContain("Worker のガードが効きません");
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("claude に --plugin-dir が無ければ置かずに失敗を返す", () => {
    const { outcome } = run(setup({ pluginDirArg: false }));
    expect(outcome).toEqual({ kind: "failed", why: "claude に --plugin-dir が無い" });
    expect(workerPluginNote(outcome)).toContain("Worker のガードが効きません");
  });
});

describe("worker-plugin の段 (qt_exec_start)", () => {
  const HUB = "https://hub.example";
  const TASK = "tsk_2dda2fe4a9904da4";
  const SESSION = "session_01EQdUt6wFCtyjnYvabAQFLg";
  const json = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {},
    text: JSON.stringify(body),
  });

  function fakeCaps(wp: { exitCode: number; stdout: string; stderr?: string }) {
    const scripts: string[] = [];
    const fetch = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      if (method === "PATCH")
        return json(200, { id: LEASE, external_ref: body.external_ref_patch });
      if (method === "POST" && url.endsWith("/release"))
        return json(200, { id: LEASE, status: "released", ...body });
      if (method === "POST" && url.endsWith("/v1/leases"))
        return json(201, { id: LEASE, agent_id: "ex1", project_id: "demo" });
      if (url.includes("/v1/leases/"))
        return json(200, {
          id: LEASE,
          agent_id: "ex1",
          host_id: "mac-a",
          project_id: "demo",
          task_id: TASK,
          external_ref: {},
        });
      if (/\/(agents|hosts|providers)\//.test(url))
        return json(
          200,
          resourceBody(url, {
            id: "ex1",
            kind: "claude-local",
            capabilities: [],
            config: { ...AGENT_CONFIG["claude-local"], ssh_host: "win-a" },
          }),
        );
      if (url.includes("/v1/projects/"))
        return json(200, {
          id: "demo",
          repo: "https://github.com/sample-team/demo",
          config: { ...PROJECT_CONFIG, branch_policy: { mode: "direct", base: "main" } },
        });
      if (url.includes("/v1/artifacts")) return json(200, { items: [] });
      if (url.includes("/v1/tasks"))
        return json(200, { id: TASK, title: "タスク", status: "in_progress" });
      return json(404, { error: { code: "not_found", message: url } });
    };
    const toolCall = async () => ({ result: [{ type: "text", text: "{}" }] });
    const processRun = async (argv: readonly string[]) => {
      const script = argv[2] ?? "";
      scripts.push(script);
      const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
      if (script === "printenv HOME") return ok("/home/user\n");
      if (script.includes("QT_NO_REPO"))
        return ok("QT_HOME=/home/user\nQT_CHANGES=0\nQT_BRANCH=main\n");
      if (script.includes("QT_SERVED_NONE")) return ok("QT_SERVED_NONE\n");
      if (script.includes("QT_WP_")) return { stderr: "", ...wp };
      if (script.includes("echo QT_STARTED")) return ok("TRUST_CREATED\nQT_STARTED\n");
      if (script.includes("grep -o")) return ok(`https://claude.ai/code/${SESSION}\n`);
      return ok("");
    };
    return {
      caps: { fetch: askedByHuman(fetch), toolCall, processRun } as unknown as Caps,
      scripts,
    };
  }

  const start = (caps: Caps) =>
    runExecTool(caps, HUB, "qt_exec_start", {
      project_id: "demo",
      agent_id: "ex1",
      host_id: "mac-a",
      task_id: TASK,
      goal: "目的",
      acceptance: ["条件"],
    }) as Promise<{
      error?: string;
      prepare?: { step: string; note: string }[];
      external_ref?: Record<string, unknown>;
    }>;
  const idx = (scripts: string[], s: string) => scripts.findIndex((x) => x.includes(s));

  beforeEach(() => {
    state.execStatusCache = {};
    state.leaseEpoch = {};
    state.wakeQueue = emptyWakeQueue();
  });

  it("置き場を用意してから --plugin-dir 付きで Worker を起こし、結果の prepare に出す", async () => {
    const { caps, scripts } = fakeCaps({
      exitCode: 0,
      stdout: `QT_WP_DIR=${PLUGIN_DIR}\nQT_WP_SHA=abc1234cccc\nQT_WP_PLACED\nQT_WP_READY\n`,
    });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(idx(scripts, "QT_WP_")).toBeGreaterThanOrEqual(0);
    expect(idx(scripts, "QT_WP_")).toBeLessThan(idx(scripts, "echo QT_STARTED"));
    // 起動の引数に置き場が渡り、user スコープへ入れるコマンドは無い
    const startScript = scripts[idx(scripts, "echo QT_STARTED")] ?? "";
    expect(startScript).toContain(`--plugin-dir "${PLUGIN_DIR}" remote-control --spawn session`);
    expect(scripts.join("\n")).not.toContain("--scope user");
    expect(out.external_ref?.worker_plugin_dir).toBe(PLUGIN_DIR);
    expect(out.prepare).toEqual([
      {
        step: "worker-plugin",
        note: `quartetto-worker (abc1234) を ${PLUGIN_DIR} に置き、--plugin-dir で渡します`,
      },
    ]);
    expect(state.wakeQueue.items).toEqual([]);
  });

  it("置き場が既にあれば prepare に何も出さず、それでも --plugin-dir で渡す", async () => {
    const { caps, scripts } = fakeCaps({
      exitCode: 0,
      stdout: `QT_WP_DIR=${PLUGIN_DIR}\nQT_WP_SHA=abc1234cccc\nQT_WP_READY\n`,
    });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(out.prepare).toBeUndefined();
    const startScript = scripts[idx(scripts, "echo QT_STARTED")] ?? "";
    expect(startScript).toContain(`--plugin-dir "${PLUGIN_DIR}"`);
  });

  it("置き場を用意できなくても Worker を起こし、ガードが効かないことを prepare と起こしに出す", async () => {
    for (const wp of [
      {
        exitCode: 0,
        stdout: "QT_WP_FAIL=プラグインの置き場を置けない (clone 失敗): network down\n",
      },
      { exitCode: 255, stdout: "", stderr: "ssh: connect to host win-a: Connection refused" },
    ]) {
      state.wakeQueue = emptyWakeQueue();
      const { caps, scripts } = fakeCaps(wp);
      const out = await start(caps);
      expect(out.error).toBeUndefined();
      expect(idx(scripts, "echo QT_STARTED")).toBeGreaterThan(idx(scripts, "QT_WP_"));
      // 置き場が無いので --plugin-dir は付けない (起動自体を失敗させない)
      const startScript = scripts[idx(scripts, "echo QT_STARTED")] ?? "";
      expect(startScript).not.toContain("--plugin-dir");
      expect(out.prepare?.[0]?.step).toBe("worker-plugin");
      expect(out.prepare?.[0]?.note).toContain("Worker のガードが効きません");
      expect(state.wakeQueue.items).toHaveLength(1);
      expect(state.wakeQueue.items[0]).toMatchObject({
        kind: "worker-plugin",
        category: "attention",
      });
      expect(state.wakeQueue.items[0]?.text).toContain("ガードが効きません");
    }
  });

  it("claude-api の起動の引数にも置き場が --plugin-dir で渡る", () => {
    const lease = {
      lease: {
        id: LEASE,
        agent_id: "api-mac",
        task_id: TASK,
        external_ref: { worker_plugin_dir: PLUGIN_DIR },
      },
      worker: {
        id: "api-mac",
        kind: "claude-api",
        capabilities: [],
        config: { ...AGENT_CONFIG["claude-api"] },
      },
      project: { id: "demo", repo: "sample-team/demo", config: { ...PROJECT_CONFIG } },
      task: { id: TASK, title: "タスク" },
    } as never;
    const command = claudeApiSpec.runCommand(lease, {
      binary: "~/.local/libexec/claude-code/claude",
      binaryShell: '"$qt_bin"',
      model: null,
      dir: "/home/user/.local/share/quartetto/claude-api/x",
      resumeSessionId: null,
      extraArgs: "",
    });
    expect(command).toContain(`--plugin-dir "${PLUGIN_DIR}"`);
    expect(command).not.toContain("--scope user");
  });
});
