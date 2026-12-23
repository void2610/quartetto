// Console と MCP から変える、プロジェクトの登録と設定
import { branchPolicySchema, labelsSchema, repoSchema, slugSchema } from "@quartetto/core";
import { applySharedRules, briefRules } from "@quartetto/core/pure/project-setup";
import { z } from "zod";
import { projectLabel } from "./console-settings.js";
import { now, parseJson, stringifyJson } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import { checkAppInstallation } from "./github-app.js";

const rule = z.string().trim().min(1).max(2000);
const label = { display_name: z.string().nullable(), emoji: z.string().nullable() };
const branch = branchPolicySchema.pick({ mode: true }).extend({
  base: z
    .string()
    .max(240)
    .regex(/^[\w./-]+$/, "base ブランチの名前を確認してください"),
});

const settings = z
  .object({
    id: slugSchema,
    expected_updated_at: z.string(),
    ...label,
    branch_policy: branch,
    default_requires: labelsSchema,
    brief_rules: z.array(rule).max(50),
    shared_rules: z
      .array(
        z
          .object({ from: z.string().nullable(), to: rule, projects: z.array(slugSchema).max(100) })
          .strict(),
      )
      .max(50),
  })
  .strict();

const creation = z
  .object({
    repo: repoSchema,
    ...label,
    branch_policy: branch,
    default_requires: labelsSchema,
    rules_from: slugSchema.nullable(),
  })
  .strict();

const configOf = async (db: D1Database, id: string) =>
  db
    .prepare("SELECT config FROM projects WHERE id=? AND status='active'")
    .bind(id)
    .first<{ config: string }>();

export async function updateProject(db: D1Database, input: unknown) {
  const { id, expected_updated_at, branch_policy, default_requires, brief_rules, shared_rules } =
    settings.parse(input);
  const { emoji, displayName } = projectLabel(settings.parse(input));
  if (!(await configOf(db, id))) throw notFound("project");
  // 続けて保存しても、前の版と必ず違う時刻にする
  const saved = new Date(
    Math.max(Date.now(), (Date.parse(expected_updated_at) || 0) + 1),
  ).toISOString();
  const writes = [
    db
      .prepare(
        `UPDATE projects SET emoji=?,display_name=?,updated_at=?,config=json_set(config,
           '$.branch_policy.mode',?,'$.branch_policy.base',?,
           '$.default_requires',json(?),'$.brief_rules',json(?))
         WHERE id=? AND updated_at=? AND status='active'`,
      )
      .bind(
        emoji,
        displayName,
        saved,
        branch_policy.mode,
        branch_policy.base,
        stringifyJson(default_requires),
        stringifyJson(brief_rules),
        id,
        expected_updated_at,
      ),
  ];
  const others = [...new Set(shared_rules.flatMap((s) => s.projects))].filter((p) => p !== id);
  for (const other of others) {
    const row = await configOf(db, other);
    if (!row) throw notFound("project");
    const rules = applySharedRules(
      briefRules(parseJson<Record<string, unknown>>(row.config, {})),
      shared_rules.filter((s) => s.projects.includes(other)),
    );
    // 元のプロジェクトを保存できたときだけ反映する
    writes.push(
      db
        .prepare(
          `UPDATE projects SET updated_at=?,config=json_set(config,'$.brief_rules',json(?))
           WHERE id=? AND config=? AND EXISTS(SELECT 1 FROM projects WHERE id=? AND updated_at=?)`,
        )
        .bind(saved, stringifyJson(rules), other, row.config, id, saved),
    );
  }
  const [main, ...rest] = await db.batch(writes);
  if (!main?.meta.changes)
    throw new ApiError(
      "stale_base",
      "別の画面で設定が変更されました。最新の設定を読み込んでから、もう一度保存してください",
    );
  return { ok: true, skipped: others.filter((_, i) => !rest[i]?.meta.changes) };
}

/** GitHub App の入ったリポジトリを登録する。id はリポジトリ名から決める */
export async function registerProject(
  env: Env,
  input: { name: string; repo: string; config: Record<string, unknown> },
): Promise<string> {
  const db = env.DB;
  const dup = await db
    .prepare("SELECT id,status FROM projects WHERE repo = ?")
    .bind(input.repo)
    .first<{ id: string; status: string }>();
  if (dup)
    throw new ApiError(
      "already_exists",
      dup.status === "archived"
        ? "このリポジトリはアーカイブ済みです。一覧の「アーカイブ済み」から戻してください"
        : "このリポジトリは登録済みです",
      { existing_id: dup.id },
    );
  const installation = await checkAppInstallation(env, (url, init) => fetch(url, init), input.repo);
  if (installation !== "installed")
    throw new ApiError(
      "app_not_installed",
      installation === "not_configured"
        ? "Hub に GitHub App が設定されていません"
        : "GitHub App がこのリポジトリを利用できません。リポジトリ名と、GitHub App のアクセス先を確認してください",
      { repo: input.repo, reason: installation },
    );
  const base =
    (input.repo.split("/")[1] ?? "project").toLowerCase().replace(/[^a-z0-9-]/g, "-") || "project";
  const clash = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(base).first();
  const id = clash ? `${base}-${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}` : base;
  const ts = now();
  await db
    .prepare(
      "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    )
    .bind(id, input.name, input.repo, stringifyJson(input.config), ts, ts)
    .run();
  return id;
}

export async function createProject(env: Env, input: unknown) {
  const { repo, branch_policy, default_requires, rules_from, ...rest } = creation.parse(input);
  const { emoji, displayName } = projectLabel(rest);
  const source = rules_from ? await configOf(env.DB, rules_from) : null;
  if (rules_from && !source) throw notFound("project");
  const rules = source ? briefRules(parseJson<Record<string, unknown>>(source.config, {})) : [];
  const id = await registerProject(env, {
    name: repo.split("/")[1] ?? repo,
    repo,
    config: {
      branch_policy,
      default_requires,
      ...(rules.length ? { brief_rules: rules } : {}),
    },
  });
  if (emoji || displayName)
    await env.DB.prepare("UPDATE projects SET emoji=?,display_name=? WHERE id=?")
      .bind(emoji, displayName, id)
      .run();
  return { id };
}

const archive = z.object({ id: slugSchema, archived: z.boolean() }).strict();

export async function archiveProject(db: D1Database, input: unknown) {
  const { id, archived } = archive.parse(input);
  if (!(await db.prepare("SELECT 1 FROM projects WHERE id=?").bind(id).first()))
    throw notFound("project");
  const result = await db
    .prepare(
      `UPDATE projects SET status=?,updated_at=? WHERE id=?
       AND (?='active' OR (
         NOT EXISTS(SELECT 1 FROM leases WHERE project_id=projects.id AND status='active')
         AND NOT EXISTS(SELECT 1 FROM worker_starts s JOIN tasks t ON t.id=s.task_id
           WHERE t.project_id=projects.id AND s.status IN ('queued','starting','running','held'))))`,
    )
    .bind(archived ? "archived" : "active", now(), id, archived ? "archived" : "active")
    .run();
  if (!result.meta.changes)
    throw new ApiError(
      "project_busy",
      "実行中か順番待ちの作業があります。終わってからアーカイブしてください",
    );
  return { ok: true };
}
