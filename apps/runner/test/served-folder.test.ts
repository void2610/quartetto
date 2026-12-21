// Remote Control が使っているフォルダの外で Worker を起こす段 (docs/design/worker-lifecycle.md の3節)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { REMOTE_CONTROL_PIDS_SHELL } from "../src/host-shell.js";
import { servedFolderCleanupScript, servedFolderPrepareScript } from "../src/served-folder.js";
import { state } from "../src/state.js";
import { AGENT_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";
import { decodedLaunch, startFixtureWorker } from "./worker-start-fixture.js";

const HUB = "https://hub.example";
const LEASE = "lse_bbbbbbbbbbbbbbbb";
const ORIGINAL = "/Users/user/Documents/GitHub/demo";
const CLONE = "/Users/user/.local/share/quartetto/workdirs/demo";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

interface Opts {
  /** 準備の段の見分けの答え */
  served?: boolean;
  /** 起動ログにセッションの URL が出ない (起動に失敗する) */
  spawnFails?: boolean;
  /** Hub にある lease の external_ref (close・cancel 用) */
  externalRef?: Record<string, unknown>;
  /** 片付けのスクリプトの出力 */
  cleanupOut?: string;
}

function fakeCaps(opts: Opts = {}) {
  const scripts: string[] = [];
  const patches: Record<string, unknown>[] = [];
  let externalRef: Record<string, unknown> = { ...(opts.externalRef ?? {}) };
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    if (method === "PATCH") {
      patches.push(body);
      externalRef = { ...externalRef, ...(body.external_ref_patch as Record<string, unknown>) };
      return jsonResponse(200, { id: LEASE, external_ref: externalRef });
    }
    if (method === "POST" && url.endsWith("/release"))
      return jsonResponse(200, { id: LEASE, status: "released", ...body });
    if (method === "POST" && url.endsWith("/v1/leases"))
      return jsonResponse(201, { id: LEASE, agent_id: "ex1", project_id: "demo" });
    if (url.includes("/v1/leases?")) return jsonResponse(200, { items: [] });
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: LEASE,
        agent_id: "ex1",
        host_id: "mac-a",
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
        external_ref: externalRef,
      });
    if (/\/(agents|hosts|providers)\//.test(url))
      return jsonResponse(
        200,
        resourceBody(url, {
          id: "ex1",
          kind: "claude",
          capabilities: [],
          config: { ...AGENT_CONFIG["claude-cli"], ssh_host: "mac-b" },
        }),
      );
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { ...PROJECT_CONFIG },
      });
    if (url.includes("/v1/artifacts")) return jsonResponse(200, { items: [] });
    if (url.includes("/v1/tasks"))
      return jsonResponse(200, {
        id: "tsk_aaaaaaaaaaaaaaaa",
        title: "タスク",
        status: "in_progress",
      });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const toolCall = async () => ({ result: [{ type: "text", text: "{}" }] });
  const processRun = async (argv: readonly string[]) => {
    const script = argv[2] ?? "";
    scripts.push(script);
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (script === "printenv HOME" || script.endsWith('printf %s "$HOME"'))
      return ok("/Users/user\n");
    if (script.includes("QT_SERVED_NONE"))
      return ok(
        opts.served
          ? `QT_SERVED_BY=端末の claude remote-control (pid 42)\nQT_WORKDIR=${CLONE}\n`
          : "QT_SERVED_NONE\n",
      );
    if (script.includes("QT_REMOVED")) return ok(opts.cleanupOut ?? "QT_REMOVED\n");
    if (script.includes("printf 'QT_WORKDIR="))
      return ok(`QT_WORKDIR=${opts.served ? CLONE : ORIGINAL}\n`);
    if (script.includes("/run.sh")) {
      if (opts.spawnFails) return { exitCode: 1, stdout: "", stderr: "spawn failed" };
      return ok("42\n");
    }
    if (script.includes("status --porcelain")) return ok("dirty=0 unpushed=0\n");
    return ok("");
  };
  const caps = { fetch: askedByHuman(fetch), toolCall, processRun } as unknown as Caps;
  return { caps, scripts, patches };
}

const start = (caps: Caps) =>
  startFixtureWorker(caps, HUB, {
    project_id: "demo",
    agent_id: "ex1",
    host_id: "mac-a",
    task_id: "tsk_aaaaaaaaaaaaaaaa",
    goal: "目的",
    acceptance: ["条件"],
  }) as Promise<{
    external_ref?: Record<string, unknown>;
    error?: string;
    cleanup?: { step: string; ok: boolean; note: string | null }[];
  }>;

const startScript = (scripts: string[]) =>
  scripts.find((s) => s.includes("printf 'QT_WORKDIR=")) ?? "";

beforeEach(() => {});

describe("served-folder の段: 始めるとき", () => {
  it("Remote Control が使っているフォルダなら別の clone で起こし、元のフォルダの作業ツリーに触れない", async () => {
    const { caps, scripts } = fakeCaps({ served: true });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    // Claude アプリが前の Worker の clone を受け持つので、lease ごとに別の置き場へ写す
    const prepare = scripts.find((x) => x.includes("QT_SERVED_NONE")) ?? "";
    expect(prepare).toContain(`dst="$HOME/.local/share/quartetto/workdirs/demo-${LEASE}"`);
    const s = startScript(scripts);
    expect(s).toContain(`git -C "${CLONE}"`);
    expect(decodedLaunch(scripts.find((s) => s.includes("/run.sh")) ?? "")).toContain(CLONE);
    // 元のフォルダで git を走らせない (切り替え・pull・ブランチ作り)
    for (const script of scripts.filter((x) => !x.includes("QT_SERVED_NONE"))) {
      expect(script).not.toContain(`git -C "${ORIGINAL}"`);
      expect(script).not.toContain(`git -C "$HOME/Documents/GitHub/demo"`);
    }
    // 控えに残し、閉じるときの片付けが読める
    expect(out.external_ref).toMatchObject({
      prepared_workdir: CLONE,
      workdir: CLONE,
      prepared_workdir_reason: "端末の claude remote-control (pid 42)",
    });
  });

  it("Remote Control が使っていないフォルダなら、いままでどおりそのフォルダで起こす", async () => {
    const { caps, scripts } = fakeCaps({ served: false });
    const out = await start(caps);
    expect(out.error).toBeUndefined();
    expect(startScript(scripts)).toContain('git -C "$HOME/Documents/GitHub/demo"');
    expect(startScript(scripts)).not.toContain(CLONE);
    expect(out.external_ref?.prepared_workdir).toBeUndefined();
    expect(out.external_ref?.workdir).toBe(ORIGINAL);
    expect(scripts.some((x) => x.includes("QT_REMOVED"))).toBe(false);
  });

  it("起動に失敗したら作った clone を消し、結果の cleanup に出す", async () => {
    const { caps, scripts } = fakeCaps({ served: true, spawnFails: true });
    const out = await start(caps);
    expect(out.error).toContain("spawn failed");
    expect(out.cleanup).toContainEqual({
      step: "served-folder",
      ok: true,
      note: `作業フォルダ ${CLONE} を消しました`,
    });
    expect(scripts.find((x) => x.includes("QT_REMOVED"))).toContain(`rm -rf "${CLONE}"`);
  });
});

describe("served-folder のスクリプト", () => {
  it("Quartetto の Worker の remote-control は数えず、自分自身にも当たらない形で探す", () => {
    const s = servedFolderPrepareScript("$HOME/Documents/GitHub/demo", "$HOME/w/demo");
    expect(s).toContain(REMOTE_CONTROL_PIDS_SHELL);
    expect(s).toContain('*"qt-lse_"*) continue');
    expect(s).toContain("daemon.status.json");
    expect(s).toContain('git -C "$dst" remote set-url origin "$url"');
  });

  it("デスクトップの Claude アプリが受け持つフォルダなら別の clone へ写し、serve が off なら写さない", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "qt-served-")));
    try {
      const src = join(home, "demo");
      mkdirSync(src);
      execFileSync("git", ["init", "-q", src]);
      execFileSync("git", ["-C", src, "remote", "add", "origin", src]);
      execFileSync("git", [
        "-C",
        src,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      ]);
      const appDir = join(home, "Library", "Application Support", "Claude");
      mkdirSync(appDir, { recursive: true });
      const writeState = (serve: string) =>
        writeFileSync(
          join(appDir, "remote-control-state.json"),
          JSON.stringify({
            version: 1,
            identities: {
              "org:acct": { serve, folders: { [src]: { environmentId: "env_x", keys: [src] } } },
            },
          }),
        );
      const run = () =>
        execFileSync(
          "bash",
          ["-c", servedFolderPrepareScript(src, join(home, "w", "demo-lse_x"))],
          {
            env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
            encoding: "utf8",
          },
        );
      writeState("on");
      const on = run();
      expect(on).toContain("QT_SERVED_BY=Claude アプリの Remote Control");
      expect(on).toContain(`QT_WORKDIR=${join(home, "w", "demo-lse_x")}`);
      writeState("off");
      expect(run()).toContain("QT_SERVED_NONE");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("新しい clone は origin の main から始まり、未 push のコミットを pull --rebase で落とさない", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "qt-served-")));
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const commitFile = (repo: string, name: string, msg: string) => {
        writeFileSync(join(repo, name), msg);
        execFileSync("git", ["-C", repo, "add", name]);
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-q",
          "-m",
          msg,
        ]);
        return git(repo, "rev-parse", "HEAD");
      };
      // bare の R にコミット A だけがある
      const R = join(home, "R.git");
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", R]);
      const seed = join(home, "seed");
      execFileSync("git", ["clone", "-q", R, seed]);
      const A = commitFile(seed, "a.txt", "A");
      execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);
      // src は R の clone で、未 push のコミット B を持つ
      const src = join(home, "src");
      execFileSync("git", ["clone", "-q", R, src]);
      const B = commitFile(src, "b.txt", "B");
      expect(git(R, "rev-parse", "main")).toBe(A);
      expect(git(src, "rev-parse", "HEAD")).toBe(B);
      // src が Claude アプリに使われていることにする
      const appDir = join(home, "Library", "Application Support", "Claude");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "remote-control-state.json"),
        JSON.stringify({
          version: 1,
          identities: {
            "org:acct": {
              serve: "on",
              folders: { [src]: { environmentId: "env_x", keys: [src] } },
            },
          },
        }),
      );
      const dst = join(home, "w", "demo-lse_x");
      const run = () =>
        execFileSync("bash", ["-c", servedFolderPrepareScript(src, dst)], {
          env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
          encoding: "utf8",
        });
      const out = run();
      expect(out).toContain("QT_WORKDIR=");
      // (b) dst の手元の main は GitHub (R) の A で、B からは始まらない
      expect(git(dst, "rev-parse", "HEAD")).toBe(A);
      // Worker が src から B を取り込んだ後、pull --rebase しても B が落ちない
      execFileSync("git", ["-C", dst, "fetch", "-q", src, "main"]);
      execFileSync("git", ["-C", dst, "merge", "-q", "--ff-only", "FETCH_HEAD"]);
      expect(git(dst, "rev-parse", "HEAD")).toBe(B);
      execFileSync("git", [
        "-C",
        dst,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "pull",
        "--rebase",
      ]);
      expect(git(dst, "rev-parse", "HEAD")).toBe(B);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("使い回しの clone では reset も reflog の消去も起きない", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "qt-served-")));
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const R = join(home, "R.git");
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", R]);
      const seed = join(home, "seed");
      execFileSync("git", ["clone", "-q", R, seed]);
      writeFileSync(join(seed, "a.txt"), "A");
      execFileSync("git", ["-C", seed, "add", "a.txt"]);
      execFileSync("git", [
        "-C",
        seed,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "-m",
        "A",
      ]);
      execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);
      const src = join(home, "src");
      execFileSync("git", ["clone", "-q", R, src]);
      const appDir = join(home, "Library", "Application Support", "Claude");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "remote-control-state.json"),
        JSON.stringify({
          version: 1,
          identities: {
            "org:acct": {
              serve: "on",
              folders: { [src]: { environmentId: "env_x", keys: [src] } },
            },
          },
        }),
      );
      const dst = join(home, "w", "demo-lse_x");
      const run = () =>
        execFileSync("bash", ["-c", servedFolderPrepareScript(src, dst)], {
          env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
          encoding: "utf8",
        });
      run();
      // Worker の書きかけのコミット C を dst に作る
      writeFileSync(join(dst, "c.txt"), "C");
      execFileSync("git", ["-C", dst, "add", "c.txt"]);
      execFileSync("git", [
        "-C",
        dst,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "-m",
        "C",
      ]);
      const C = git(dst, "rev-parse", "HEAD");
      run();
      expect(git(dst, "rev-parse", "HEAD")).toBe(C);
      expect(git(dst, "reflog")).toContain("C");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("片付けは書きかけと未 push のコミットを数えてから消す", () => {
    const s = servedFolderCleanupScript(CLONE);
    expect(s.indexOf("status --porcelain")).toBeLessThan(s.indexOf("rm -rf"));
    expect(s).toContain("--branches --not --remotes");
  });
});
