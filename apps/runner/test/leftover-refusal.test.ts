import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { afterEach, beforeEach, expect, it } from "vitest";
import { unpushedWorkRefusal } from "../src/adapters/workspace-git.js";
import { workDirShell } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { prepareLeftoverWork } from "../src/leftover-work.js";

let home: string;
let source: string;
let lease: LeaseWithContext;
const env = () => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: home,
    env: env(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const caps = {
  selfHost: async () => ({ hostname: "device" }),
  processRun: async ([cmd, ...args]: string[]) => {
    if (cmd !== "/bin/sh") throw new Error("unexpected host");
    const result = spawnSync(cmd, args, { env: env(), encoding: "utf8", cwd: home });
    return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
  },
  fetch: async () => ({ ok: true, status: 200, headers: {}, text: JSON.stringify({ items: [] }) }),
} as unknown as Caps;
const prepare = async () => {
  const result = await prepareLeftoverWork(caps, lease, { hubUrl: "https://hub.example" });
  if (result && typeof result === "object") lease.lease.external_ref = result.external_ref ?? null;
  return result;
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "qt test-"));
  source = join(home, "sample");
  const remote = join(home, "remote.git");
  git("init", "--bare", "--initial-branch=main", remote);
  git("clone", remote, source);
  git(
    "-C",
    source,
    "-c",
    "user.email=fixture@example.org",
    "-c",
    "user.name=Fixture",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("-C", source, "push", "-u", "origin", "main");
  git("-C", source, "switch", "-c", "work/other");
  writeFileSync(join(source, "draft.md"), "personal draft");
  lease = {
    lease: {
      id: "lse_bbbbbbbbbbbbbbbb",
      task_id: "tsk_aaaaaaaaaaaaaaaa",
      host_id: "device",
      external_ref: {},
    },
    worker: {
      id: "codex",
      kind: "codex",
      capabilities: [],
      config: { ssh_host: "device", repo_root: home },
    },
    project: {
      id: "sample",
      repo: "example/sample",
      config: { branch_policy: { mode: "pr", base: "main" } },
    },
  };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("別の作業の変更があれば、複製を作らず、フォルダに触れずに起動を断る", async () => {
  git("-C", source, "add", "draft.md");
  const before = git("-C", source, "write-tree");
  expect(await prepare()).toMatch(/未コミットの変更 1 件.*別のマシンで始めるか/);
  expect(workDirShell(lease)).toBe(source);
  expect(existsSync(join(home, ".local/share/quartetto/workdirs"))).toBe(false);
  expect(git("-C", source, "branch", "--show-current")).toBe("work/other");
  expect(git("-C", source, "write-tree")).toBe(before);
  expect(readFileSync(join(source, "draft.md"), "utf8")).toBe("personal draft");
});

it("origin がなければ、持ち主の分からない作業ブランチでも起動しない", async () => {
  git("-C", source, "remote", "remove", "origin");
  expect(await prepare()).toMatch(/未コミット/);
  expect(readFileSync(join(source, "draft.md"), "utf8")).toEqual("personal draft");
});

function commitDraft() {
  git("-C", source, "add", "draft.md");
  git(
    "-C",
    source,
    "-c",
    "user.email=fixture@example.org",
    "-c",
    "user.name=Fixture",
    "commit",
    "-m",
    "user draft",
  );
  return git("-C", source, "rev-parse", "HEAD");
}

it("差分がなくても、別の作業の未 push コミットがあれば起動を断る", async () => {
  const original = commitDraft();
  expect(git("-C", source, "status", "--porcelain")).toBe("");
  expect(await prepare()).toMatch(/未 push のコミット 1 件/);
  expect(git("-C", source, "rev-parse", "HEAD")).toBe(original);
});

it("origin の無いリポジトリのコミットは未 push として数えない", async () => {
  commitDraft();
  git("-C", source, "remote", "remove", "origin");
  expect(await prepare()).toBeNull();
  expect(workDirShell(lease)).toBe(source);
  expect(await unpushedWorkRefusal(caps, lease)).toBeNull();
});

it("前の担当が同じ作業ブランチに残した未 push コミットはそのまま使う", async () => {
  const original = commitDraft();
  const prior = {
    id: "lse_previous",
    task_id: lease.lease.task_id,
    status: "released",
    release_reason: "failed",
    external_ref: { workdir: source, brief_branch: "work/other" },
  };
  const previousCaps = {
    ...caps,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: {},
      text: JSON.stringify({ items: [prior] }),
    }),
  } as unknown as Caps;
  expect(
    await prepareLeftoverWork(previousCaps, lease, { hubUrl: "https://hub.example" }),
  ).toBeNull();
  expect(git("-C", source, "rev-parse", "HEAD")).toBe(original);
  expect(await unpushedWorkRefusal(caps, lease)).toMatch(/未 push のコミット 1 件/);
});
