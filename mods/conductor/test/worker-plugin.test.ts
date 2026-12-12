// 実行先の quartetto-worker を marketplace の HEAD にそろえる段 (docs/design/worker-lifecycle.md の8節)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { runExecTool } from "../src/exec-tools.js";
import { state } from "../src/state.js";
import { emptyWakeQueue } from "../src/wake-queue.js";
import { parseWorkerPlugin, workerPluginScript } from "../src/worker-plugin.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG, askedByHuman } from "./fixtures.js";

const LEASE = "lse_bbbbbbbbbbbbbbbb";

describe("worker-plugin のスクリプト", () => {
  let dir: string;
  let head: string;

  // 偽の claude と ps を PATH の先頭に置き、config は一時フォルダにして、実物のシェルで流す
  function setup(opts: { installed?: string; busy?: string[]; updateFails?: boolean } = {}) {
    dir = mkdtempSync(join(tmpdir(), "qt-wp-"));
    const bin = join(dir, "bin");
    const cfg = join(dir, "cfg");
    const mk = join(cfg, "plugins/marketplaces/quartetto");
    mkdirSync(bin, { recursive: true });
    mkdirSync(mk, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", mk, ...args])
        .toString()
        .trim();
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
    head = git("rev-parse", "HEAD");
    const installed = (sha: string) =>
      JSON.stringify({
        version: 2,
        plugins: { "quartetto-worker@quartetto": [{ scope: "user", gitCommitSha: sha }] },
      });
    if (opts.installed !== undefined) {
      writeFileSync(join(cfg, "plugins/installed_plugins.json"), installed(opts.installed));
    }
    writeFileSync(
      join(cfg, "plugins/known_marketplaces.json"),
      JSON.stringify({ quartetto: { installLocation: mk } }),
    );
    writeFileSync(
      join(bin, "claude"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${dir}/calls"`,
        opts.updateFails
          ? 'case "$*" in *"marketplace update"*) echo "network down" >&2; exit 1 ;; esac'
          : "",
        `case "$*" in *"plugin install"*) printf '%s' '${installed(head)}' > "${cfg}/plugins/installed_plugins.json" ;; esac`,
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    const busy = (opts.busy ?? []).map(
      (l, i) =>
        `${100 + i} claude remote-control --spawn session --name qt-${l} --permission-mode bypassPermissions`,
    );
    writeFileSync(
      join(bin, "ps"),
      ["#!/bin/sh", `cat <<'EOF'`, "1 /sbin/init", ...busy, "EOF"].join("\n"),
      { mode: 0o755 },
    );
    return { bin, cfg };
  }

  function run(env: { bin: string; cfg: string }) {
    const out = execFileSync("/bin/sh", ["-c", workerPluginScript(LEASE)], {
      env: { ...process.env, PATH: `${env.bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: env.cfg },
    }).toString();
    let calls = "";
    try {
      calls = readFileSync(join(dir, "calls"), "utf8");
    } catch {}
    return { outcome: parseWorkerPlugin(out), calls };
  }

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("入っている版が marketplace の HEAD と違えば update してから uninstall / install で入れ直す", () => {
    const { outcome, calls } = run(setup({ installed: "067e871aaaa" }));
    expect(outcome).toEqual({ kind: "reinstalled", from: "067e871aaaa", to: head });
    expect(calls.trim().split("\n")).toEqual([
      "plugin marketplace update quartetto",
      "plugin uninstall quartetto-worker@quartetto --scope user",
      "plugin install quartetto-worker@quartetto --scope user",
    ]);
  });

  it("同じ版なら入れ直さない", () => {
    const env = setup();
    writeFileSync(
      join(env.cfg, "plugins/installed_plugins.json"),
      JSON.stringify({
        plugins: { "quartetto-worker@quartetto": [{ scope: "user", gitCommitSha: head }] },
      }),
    );
    const { outcome, calls } = run(env);
    expect(outcome).toEqual({ kind: "current", sha: head });
    expect(calls).not.toContain("uninstall");
  });

  it("ほかの Worker が動いていれば入れ直さない。起こそうとしている lease 自身は数えない", () => {
    const { outcome, calls } = run(
      setup({ installed: "067e871aaaa", busy: ["lse_95de873a55db4cdc", LEASE] }),
    );
    expect(outcome).toEqual({ kind: "skipped_busy", from: "067e871aaaa", to: head, pids: ["100"] });
    expect(calls).not.toContain("uninstall");

    const self = run(setup({ installed: "067e871aaaa", busy: [LEASE] }));
    expect(self.outcome.kind).toBe("reinstalled");
  });

  it("marketplace の update に失敗したら入れ直さず失敗を返す", () => {
    const { outcome, calls } = run(setup({ installed: "067e871aaaa", updateFails: true }));
    expect(outcome).toEqual({ kind: "failed", why: "marketplace の update に失敗: network down" });
    expect(calls).not.toContain("uninstall");
  });

  it("入っていなければ何もしない", () => {
    const { outcome, calls } = run(setup());
    expect(outcome).toEqual({ kind: "not_installed" });
    expect(calls).toBe("");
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
        return json(201, { id: LEASE, executor_id: "ex1", project_id: "demo" });
      if (url.includes("/v1/leases/"))
        return json(200, {
          id: LEASE,
          executor_id: "ex1",
          project_id: "demo",
          task_id: TASK,
          external_ref: {},
        });
      if (url.includes("/v1/executors/"))
        return json(200, {
          id: "ex1",
          kind: "claude-local",
          capabilities: [],
          config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "win-a" },
        });
      if (url.includes("/v1/projects/"))
        return json(200, {
          id: "demo",
          repo: "https://github.com/void2610/demo",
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
      executor_id: "ex1",
      task_id: TASK,
      goal: "目的",
      acceptance: ["条件"],
    }) as Promise<{ error?: string; prepare?: { step: string; note: string }[] }>;
  const idx = (scripts: string[], s: string) => scripts.findIndex((x) => x.includes(s));

  beforeEach(() => {
    state.execStatusCache = {};
    state.leaseEpoch = {};
    state.wakeQueue = emptyWakeQueue();
  });

  it("入れ直してから Worker を起こし、結果の prepare に出す", async () => {
    const { caps, scripts } = fakeCaps({
      exitCode: 0,
      stdout: "QT_WP_FROM=067e871aaaa\nQT_WP_TO=11b18bbcccc\nQT_WP_REINSTALLED\n",
    });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(idx(scripts, "QT_WP_")).toBeGreaterThanOrEqual(0);
    expect(idx(scripts, "QT_WP_")).toBeLessThan(idx(scripts, "echo QT_STARTED"));
    expect(out.prepare).toEqual([
      { step: "worker-plugin", note: "quartetto-worker を 067e871 から 11b18bb に入れ直しました" },
    ]);
    expect(state.wakeQueue.items).toEqual([]);
  });

  it("同じ版なら prepare に何も出さない", async () => {
    const { caps } = fakeCaps({ exitCode: 0, stdout: "QT_WP_FROM=a\nQT_WP_TO=a\nQT_WP_CURRENT\n" });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(out.prepare).toBeUndefined();
  });

  it("update か入れ直しに失敗しても Worker を起こし、失敗を prepare と起こしに出す", async () => {
    for (const wp of [
      { exitCode: 0, stdout: "QT_WP_FAIL=marketplace の update に失敗: network down\n" },
      { exitCode: 255, stdout: "", stderr: "ssh: connect to host win-a: Connection refused" },
    ]) {
      state.wakeQueue = emptyWakeQueue();
      const { caps, scripts } = fakeCaps(wp);
      const out = await start(caps);
      expect(out.error).toBeUndefined();
      expect(idx(scripts, "echo QT_STARTED")).toBeGreaterThan(idx(scripts, "QT_WP_"));
      expect(out.prepare?.[0]?.step).toBe("worker-plugin");
      expect(out.prepare?.[0]?.note).toContain("quartetto-worker を最新にできませんでした");
      expect(state.wakeQueue.items).toHaveLength(1);
      expect(state.wakeQueue.items[0]).toMatchObject({
        kind: "worker-plugin",
        category: "attention",
      });
      expect(state.wakeQueue.items[0]?.text).toContain("最新にできませんでした");
    }
  });
});
