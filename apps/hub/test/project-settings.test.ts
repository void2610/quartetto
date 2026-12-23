import type { ProjectSettingsInput } from "@quartetto/core/pure/project-setup";
import { beforeEach, expect, it, vi } from "vitest";
import { createConsoleService } from "../src/console-service.js";
import { archiveProject, createProject, updateProject } from "../src/project-settings.js";
import { startOnMcp } from "./mcp-fixture.js";
import { env, input } from "./runner-fixture.js";

vi.mock("../src/github-app.js", async (original) => ({
  ...(await original<object>()),
  checkAppInstallation: async (_: unknown, __: unknown, repo: string) =>
    repo.includes("private") ? "not_installed" : "installed",
}));

const common = "求められた以上の機能を足さない";
const read = async (id: string) => {
  const row = (await createConsoleService(env.DB).projects()).find((p) => p.id === id);
  if (!row) throw new Error(`${id} がありません`);
  return row;
};
const rulesOf = async (id: string) => (await read(id)).config.brief_rules;
const settings = async (
  extra: Partial<ProjectSettingsInput> = {},
): Promise<ProjectSettingsInput> => ({
  id: "game-a",
  expected_updated_at: (await read("game-a")).updated_at,
  display_name: "ゲーム A",
  emoji: "🌱",
  branch_policy: { mode: "direct", base: "develop" },
  default_requires: ["tool:unity"],
  brief_rules: [common],
  shared_rules: [],
  ...extra,
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM projects WHERE id LIKE 'game-%'").run();
  for (const [id, rules] of [
    ["game-a", [common]],
    ["game-b", ["b だけの規則", common]],
    ["game-c", []],
  ] as const)
    await env.DB.prepare(
      "INSERT INTO projects(id,name,repo,config,status,created_at,updated_at) VALUES(?1,?1,'example/' || ?1,?2,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
    )
      .bind(
        id,
        JSON.stringify({
          branch_policy: { mode: "pr", base: "main", worker_push: "task" },
          default_requires: [],
          brief_rules: rules,
          repo_paths: { desk: "~/games/a" },
        }),
      )
      .run();
});

it("設定をまとめて保存し、画面に無い設定は残す", async () => {
  await updateProject(env.DB, await settings({ brief_rules: ["新しい規則", common] }));
  const saved = await read("game-a");
  expect(saved).toMatchObject({ display_name: "ゲーム A", emoji: "🌱" });
  expect(saved.config).toEqual({
    branch_policy: { mode: "direct", base: "develop", worker_push: "task" },
    default_requires: ["tool:unity"],
    brief_rules: ["新しい規則", common],
    repo_paths: { desk: "~/games/a" },
  });
});

it("共通の規則は、選んだプロジェクトで置き換えるか末尾に足し、順番とほかの規則は変えない", async () => {
  const to = "求められた範囲だけを作る";
  const result = await updateProject(
    env.DB,
    await settings({
      brief_rules: [to],
      shared_rules: [{ from: common, to, projects: ["game-b", "game-c"] }],
    }),
  );
  expect(result).toEqual({ ok: true, skipped: [] });
  expect(await rulesOf("game-b")).toEqual(["b だけの規則", to]);
  expect(await rulesOf("game-c")).toEqual([to]);
});

it("読んだ後に変わっていたら、ほかのプロジェクトも含めて何も保存しない", async () => {
  const stale = await settings({
    shared_rules: [{ from: null, to: "共通", projects: ["game-b"] }],
  });
  await updateProject(env.DB, await settings({ display_name: "先に保存" }));
  await expect(updateProject(env.DB, stale)).rejects.toMatchObject({ code: "stale_base" });
  expect((await read("game-a")).display_name).toBe("先に保存");
  expect(await rulesOf("game-b")).toEqual(["b だけの規則", common]);
});

it("不正なアイコン・ブランチ名・無いプロジェクトでは保存しない", async () => {
  await expect(updateProject(env.DB, await settings({ emoji: "🌱🌱" }))).rejects.toThrow("絵文字");
  await expect(
    updateProject(env.DB, await settings({ branch_policy: { mode: "pr", base: "a b" } })),
  ).rejects.toThrow("base ブランチ");
  await expect(
    updateProject(
      env.DB,
      await settings({ shared_rules: [{ from: null, to: "x", projects: ["game-z"] }] }),
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  expect((await read("game-a")).display_name).toBeNull();
});

it("リポジトリを登録し、選んだプロジェクトの規則を写す", async () => {
  const create = (repo: string) =>
    createProject(env, {
      repo,
      display_name: "新作",
      emoji: null,
      branch_policy: { mode: "pr", base: "main" },
      default_requires: ["tool:unity"],
      rules_from: "game-b",
    });
  expect(await create("example/Game-New")).toEqual({ id: "game-new" });
  expect(await read("game-new")).toMatchObject({
    name: "Game-New",
    display_name: "新作",
    config: { brief_rules: ["b だけの規則", common], default_requires: ["tool:unity"] },
  });
  await expect(create("example/Game-New")).rejects.toThrow("登録済み");
  await expect(create("example/private")).rejects.toMatchObject({ code: "app_not_installed" });
});

it("作業中のプロジェクトはアーカイブせず、アーカイブしたものは一覧から外して戻せる", async () => {
  await startOnMcp(env, { ...input, request_id: "archive-1", kind: "codex" });
  const busy = input.project_id;
  await expect(archiveProject(env.DB, { id: busy, archived: true })).rejects.toMatchObject({
    code: "project_busy",
  });
  await archiveProject(env.DB, { id: "game-c", archived: true });
  const { projects, archived_projects } = await createConsoleService(env.DB).status();
  expect(projects.some((p) => p.id === "game-c")).toBe(false);
  expect(archived_projects.map((p) => p.id)).toEqual(["game-c"]);
  await archiveProject(env.DB, { id: "game-c", archived: false });
  expect((await read("game-c")).status).toBe("active");
});
