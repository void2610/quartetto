import { SLUG_RE } from "@quartetto/core/pure/ids";
import {
  workspaceFor,
  workspaceOverride,
  workspacePath,
} from "@quartetto/core/pure/workspace-path";
import { z } from "zod";
import { now, parseJson } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";

const schema = z
  .object({
    host: z.string().regex(SLUG_RE),
    project: z.string().regex(SLUG_RE).nullable(),
    previous: z.string().nullable(),
    path: z.string().nullable(),
  })
  .strict();

export async function changeWorkspace(db: D1Database, input: unknown) {
  const { host, project, previous, path } = schema.parse(input);
  const next = workspacePath(path);
  if (!next && (path !== null || !project))
    throw new ApiError(
      "validation_failed",
      "作業フォルダは ~/ または / から始まるパスで指定してください。改行、シェルの展開記号、.. は使えません",
    );
  const row = await db
    .prepare("SELECT config FROM hosts WHERE id=? AND start='relay'")
    .bind(host)
    .first<{ config: string }>();
  if (!row) throw notFound("host");
  const config = parseJson<Record<string, unknown>>(row.config, {});
  const stale = () =>
    new ApiError("stale_base", "設定が別の画面で変更されました。表示を更新してください");
  const guard = `AND NOT EXISTS(SELECT 1 FROM leases WHERE status='active' AND host_id=? AND (? IS NULL OR project_id=?))
    AND NOT EXISTS(SELECT 1 FROM worker_starts s JOIN tasks t ON s.task_id=t.id
      WHERE s.host_id=? AND s.status IN ('queued','starting','running','held') AND (? IS NULL OR t.project_id=?))`;
  let update: D1PreparedStatement;
  if (project) {
    const item = await db
      .prepare("SELECT config,repo FROM projects WHERE id=? AND status='active'")
      .bind(project)
      .first<{ config: string; repo: string | null }>();
    if (!item) throw notFound("project");
    const settings = parseJson<Record<string, unknown>>(item.config, {});
    if (!workspaceFor({ id: host, config }, { repo: item.repo, config: settings }))
      throw new ApiError(
        "requirements_unmet",
        "このプロジェクトは指定された端末でのみ実行できます",
      );
    if (workspaceOverride(settings, host) !== previous) throw stale();
    const key = `$.repo_paths."${host}"`;
    const expr = next ? "json_set(config,?,?)" : "json_remove(config,?)";
    update = db
      .prepare(`UPDATE projects SET config=${expr},updated_at=?
      WHERE id=? AND config=? AND status='active' AND EXISTS (SELECT 1 FROM hosts WHERE id=? AND config=?) ${guard}`)
      .bind(
        key,
        ...(next ? [next] : []),
        now(),
        project,
        item.config,
        host,
        row.config,
        host,
        project,
        project,
        host,
        project,
        project,
      );
  } else {
    if ((config.repo_root ?? null) !== previous) throw stale();
    update = db
      .prepare(`UPDATE hosts SET config=json_set(config,'$.repo_root',?),updated_at=?
      WHERE id=? AND config=? AND start='relay' ${guard}`)
      .bind(next, now(), host, row.config, host, null, null, host, null, null);
  }
  if (!(await update.run()).meta.changes)
    throw new ApiError(
      "precondition_failed",
      "作業中のタスクがあるか、設定が変更されました。タスクの終了後に表示を更新してください",
    );
  return { ok: true as const };
}
