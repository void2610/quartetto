import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeProfile } from "@quartetto/connection/profile";
import { afterEach, expect, it } from "vitest";
import { connect } from "../runner/connection.js";
import { ensureRunnerKey, managedRunner } from "../runner/managed.js";
import {
  checkFolder,
  checkWorkspaces,
  scanWork,
  unfinishedWork,
} from "../runner/workspace-check.js";

const homes: string[] = [];
function fresh() {
  const home = mkdtempSync(join(tmpdir(), "qt 作業場所-"));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it("日本語と空白を含むフォルダで、未配置、ファイル、時間切れを判別する", async () => {
  const home = fresh();
  writeFileSync(join(home, "file"), "test");
  expect(await checkFolder(home)).toBe("ok");
  expect(await checkFolder(join(home, "absent"))).toBe("missing");
  expect(await checkFolder(join(home, "file"))).toBe("invalid");
  expect(await checkFolder(home, 1)).toBe("timeout");
  expect(await checkFolder("~/foo/../secret")).toBe("invalid");
});

it("親フォルダが制限されていても、個別指定の別フォルダを確認できる", async () => {
  const calls: string[] = [];
  const health = await checkWorkspaces(
    {
      root: "~/Documents",
      enabled: true,
      projects: { a: "~/Documents/a", b: "~/src/work", c: "~/src/work", d: "~/Documents2/d" },
    },
    false,
    async (folder) => {
      calls.push(folder);
      return folder === "~/Documents" ? "denied" : "ok";
    },
  );
  expect(health).toEqual({
    root: "denied",
    projects: { a: "denied", b: "ok", c: "ok", d: "ok" },
    muse: false,
  });
  expect(calls).toEqual(["~/Documents", "~/src/work", "~/Documents2/d"]);
});

it("承認待ちで鍵を作り直さず、中継に秘密を渡さずに検査まで進む", async () => {
  const home = fresh();
  const env = { HOME: home, QT_CONNECTION_FILE: join(home, "connection.json") };
  let enabled = false;
  let runnerKey = "";
  const proposals: unknown[] = [];
  const checks: unknown[] = [];
  const hub = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/v1/relay/test/runner" && req.headers.authorization === "Bearer relay-test") {
      proposals.push(JSON.parse(text));
      res.end("{}");
      return;
    }
    if (req.headers.authorization !== `Bearer ${runnerKey}` || !enabled) {
      res.writeHead(401);
      res.end("{}");
      return;
    }
    if (req.method === "GET") {
      res.end(JSON.stringify({ root: home, projects: { a: home }, enabled: true, version: "v" }));
      return;
    }
    checks.push(JSON.parse(text));
    res.end("{}");
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  try {
    const address = hub.address();
    if (!address || typeof address === "string") throw Error("ポートがありません");
    writeFileSync(join(home, "relay"), "relay-test", { mode: 0o600 });
    storeProfile(env, {
      hub_url: `http://127.0.0.1:${address.port}`,
      host: "test",
      token_files: { relay: "relay" },
      operations: { repository: "owner/repo" },
    });
    ensureRunnerKey(env);
    const keyPath = join(home, "keys/runner");
    runnerKey = readFileSync(keyPath, "utf8").trim();
    ensureRunnerKey(env);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyPath, "utf8").trim() === runnerKey).toBe(true);
    const reconcile = managedRunner(env, connect("runner", env), false);
    expect(await reconcile()).toBe("pending");
    expect(await reconcile()).toBe("pending");
    expect(proposals).toEqual([{ key_hash: createHash("sha256").update(runnerKey).digest("hex") }]);
    enabled = true;
    expect(await reconcile()).toBe("enabled");
    expect(checks).toEqual([
      { version: "v", health: { root: "ok", projects: { a: "ok" }, muse: false } },
    ]);
  } finally {
    hub.close();
  }
});

it("同じ場所のフォルダと Git の作業コピーを区別し、リポジトリが配置されたら利用できる", async () => {
  const root = fresh();
  const plan = {
    enabled: true,
    root,
    projects: { files: root, source: root },
    repositories: ["source"],
  };
  expect((await checkWorkspaces(plan, false)).projects).toEqual({ files: "ok", source: "not_git" });
  execFileSync("git", ["init", "-q", root]);
  expect((await checkWorkspaces(plan, false)).projects).toEqual({ files: "ok", source: "ok" });
});

it("途中の作業は、未コミットの変更と、どのリモートにも無いコミットを数える", async () => {
  const home = fresh();
  const at = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=fixture@example.org", "-c", "user.name=Fixture", ...args],
      { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  const repo = join(home, "game");
  at("init", "-q", "--bare", "--initial-branch=main", "remote.git");
  at("clone", "-q", "remote.git", repo);
  at("-C", repo, "commit", "-q", "--allow-empty", "-m", "base");
  // リモートへ送る前のコミットは、1 件目から数える
  expect(await unfinishedWork(repo)).toEqual({ branch: "main", changes: 0, unpushed: 1 });
  at("-C", repo, "push", "-q", "-u", "origin", "HEAD");
  expect(await unfinishedWork(repo)).toBeNull();
  at("-C", repo, "switch", "-q", "-c", "feature");
  at("-C", repo, "commit", "-q", "--allow-empty", "-m", "draft");
  writeFileSync(join(repo, "a.txt"), "a");
  writeFileSync(join(repo, "b.txt"), "b");
  expect(await unfinishedWork(repo)).toEqual({ branch: "feature", changes: 2, unpushed: 1 });
  at("-C", repo, "remote", "remove", "origin");
  expect(await unfinishedWork(repo)).toMatchObject({ changes: 2, unpushed: 0 });
});

it("使えるリポジトリだけを 1 度ずつ調べ、調べられないフォルダは載せない", async () => {
  const calls: string[] = [];
  const found = await scanWork(
    {
      enabled: true,
      root: "~/src",
      projects: { a: "~/a", b: "~/a", c: "~/c", d: "~/d", e: "~/e", plain: "~/src" },
      repositories: ["a", "b", "c", "d", "e"],
    },
    {
      root: "ok",
      muse: false,
      projects: { a: "ok", b: "ok", c: "missing", d: "ok", e: "ok", plain: "ok" },
    },
    async (path) => {
      calls.push(path);
      if (path === "~/d") throw new Error("時間切れ");
      return path === "~/a" ? { branch: "x", changes: 1, unpushed: 0 } : null;
    },
  );
  expect(found).toEqual({
    a: { branch: "x", changes: 1, unpushed: 0 },
    b: { branch: "x", changes: 1, unpushed: 0 },
  });
  expect(calls).toEqual(["~/a", "~/d", "~/e"]);
});
