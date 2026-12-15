import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectBody } from "./fixtures.js";
import { call, input, withRunner } from "./runner-fixture.js";

function checkout(path: string, repo: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: path, env: { PATH: process.env.PATH, HOME: path } });
  git("init", "--quiet");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
}

it("Claude のセッションがなくても設定したリポジトリの操作だけを判定し、入力は実行しない", async () => {
  await withRunner(input, async ({ home, guard }) => {
    const cwd = join(home, "src/quartetto");
    const operation = { type: "shell", command: "touch not-executed" };
    expect(await guard(operation)).toMatchObject({ code: 2, action: "deny" });
    checkout(cwd, "sample-team/quartetto");
    expect(await guard(operation)).toEqual({ code: 0, action: "allow" });
    expect(existsSync(join(cwd, "not-executed"))).toBe(false);
    expect(await guard({ type: "write", path: "tools/demo.ts", content: "test" })).toMatchObject({
      code: 1,
      rule: "G-20",
    });
    expect(await guard({ type: "shell", command: "git push --force origin main" })).toMatchObject({
      code: 1,
      rule: "G-09",
    });
    expect(await guard({ ...operation, projectPolicies: {} })).toMatchObject({
      code: 2,
      action: "deny",
    });
    expect(await guard({ type: "unknown" })).toMatchObject({ code: 2, action: "deny" });
  });
}, 30000);

it("PR 作成時の方針とマージの許可は Hub の現在値に従い、呼び出し側から指定できない", async () => {
  await withRunner({ ...input, request_id: "guard-pr" }, async ({ home, guard }) => {
    checkout(join(home, "src/quartetto"), "sample-team/quartetto");
    const repo = "sample-team/quartetto";
    const update = async (mode: string) => {
      const result = await call(
        "projects/quartetto",
        projectBody("テスト", repo, {
          config: { branch_policy: { mode, base: "main" }, default_requires: [] },
        }),
        "hub",
        "PUT",
      );
      expect(result.status).toBe(200);
    };
    await update("direct");
    const create = { type: "shell", command: "gh pr create --title example" };
    expect(await guard(create)).toMatchObject({ code: 1, rule: "G-06" });
    await update("pr");
    expect(await guard(create)).toMatchObject({ code: 0, action: "allow" });
    const merge = { type: "merge_pr", owner: "sample-team", repo: "quartetto", number: 7 };
    expect(await guard({ ...merge, mergeGrant: {} })).toMatchObject({ code: 2, action: "deny" });
    expect(await guard(merge)).toMatchObject({ code: 1, rule: "G-08" });
    await call("conductor/session/input", {
      source: "chat",
      text: "sample-team/quartetto#7 をマージしてください",
    });
    expect(await guard(merge)).toMatchObject({ code: 0, action: "allow" });
    expect(await guard({ ...merge, number: 8 })).toMatchObject({ code: 1, rule: "G-08" });
  });
}, 30000);
