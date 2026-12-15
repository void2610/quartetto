import { expect, it } from "vitest";
import { parseProfile } from "../src/pure/connection.js";
import {
  githubRepository,
  limitHandoffOf,
  parseOperations,
  resolveOperations,
} from "../src/pure/operations.js";

it("GitHub の接続方法が異なっても所有者とリポジトリ名を保つ", () => {
  for (const remote of [
    "https://github.com/Team/Fork.git/",
    "git@github.com:team/fork.git",
    "ssh://git@github.com:22/team/fork.git",
    "github:team/fork",
  ])
    expect(githubRepository(remote)).toBe("team/fork");
  for (const remote of [
    "https://other.example/team/fork",
    "https://github.com.evil/team/fork",
    "https://github.com/group/team/fork",
    "/team/fork",
    "https://github.com/team/..",
    "https://github.com/team/fork?secret=foo",
  ])
    expect(githubRepository(remote)).toBeNull();
});

it("運用先を切り替えたときに監視先とクラウド環境を引き継がない", () => {
  const ops = parseOperations({
    repository: "Old/Repo",
    runner_owners: ["Org", "ORG"],
    organizer_environment_id: "env_demo",
  });
  expect(resolveOperations({}, ops)).toEqual({
    repository: "old/repo",
    runner_owners: ["org"],
    organizer_environment_id: "env_demo",
  });
  expect(resolveOperations({ QT_REPOSITORY: "team/fork" }, ops)).toEqual({
    repository: "team/fork",
  });
  expect(resolveOperations({})).toBeUndefined();
});

it("不正な設定と余分な秘密を拒否する", () => {
  for (const operations of [
    { repository: "a/.." },
    { repository: "a/b", runner_owners: ["../"] },
    { repository: "a/b", token: "secret" },
    { repository: "a/b", github_auth_hosts: ["-oProxyCommand=x"] },
    { repository: "a/b", organizer_environment_id: "xxx" },
  ]) {
    expect(() =>
      parseProfile(JSON.stringify({ hub_url: "https://hub.example", operations })),
    ).toThrow();
  }
});

it("上限での引き継ぎ先は運用設定に従い、別のリポジトリには適用しない", () => {
  const repository = "org/repo";
  const ops = parseOperations({ repository, limit_handoffs: { claude: "codex" } });
  expect(limitHandoffOf(ops, "claude-cli")).toBe("codex");
  expect(limitHandoffOf(ops, "antigravity")).toBeNull();
  expect(
    limitHandoffOf(resolveOperations({ QT_REPOSITORY: "other/repo" }, ops), "claude"),
  ).toBeNull();
  for (const limit_handoffs of [
    { codex: "codex" },
    { toString: "muse" },
    { conductor: "muse" },
    { codex: "unknown" },
  ])
    expect(() => parseOperations({ repository, limit_handoffs })).toThrow("limit_handoffs");
});
