// 本番のデプロイの記録 (面ごとに最新の1件) と、デプロイ待ちのタスクの一覧。
// どのコミットがどの面を変えたか・デプロイした版に含まれるかは git を持つ側 (mod) が決めて渡す。
// Hub は記録を持ち、該当タスクの状態を決め直すだけ (docs/design/task-state.md 2.3)
import {
  DEPLOY_SURFACE_NAMES,
  type DeploySurface,
  deploymentRecordSchema,
  generateId,
  isDeploySurface,
} from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { recomputeTaskState } from "../task-state.js";

interface DeploymentData {
  sha?: string;
  includes?: string[];
}

interface DeployCommit {
  sha: string;
  surfaces: DeploySurface[] | null;
}

function deployCommitOf(data: string): DeployCommit | null {
  const deploy = parseJson<Record<string, unknown>>(data, {}).deploy;
  if (!deploy || typeof deploy !== "object") return null;
  const d = deploy as Record<string, unknown>;
  if (typeof d.sha !== "string" || !d.sha) return null;
  return {
    sha: d.sha,
    surfaces: Array.isArray(d.surfaces) ? d.surfaces.filter(isDeploySurface) : null,
  };
}

/** 面ごとの最新の記録。artifacts_kind_state の kind の範囲で最大2行だけ読む */
async function readDeployments(
  db: D1Database,
): Promise<Partial<Record<DeploySurface, { sha: string; includes: string[]; at: string }>>> {
  const rows = await db
    .prepare("SELECT ref, data, updated_at FROM artifacts WHERE kind = 'deployment'")
    .all<{ ref: string; data: string; updated_at: string }>();
  const out: Partial<Record<DeploySurface, { sha: string; includes: string[]; at: string }>> = {};
  for (const row of rows.results) {
    const surface = row.ref.replace(/^deployment:/, "");
    if (!isDeploySurface(surface)) continue;
    const data = parseJson<DeploymentData>(row.data, {});
    out[surface] = {
      sha: typeof data.sha === "string" ? data.sha : "",
      includes: Array.isArray(data.includes) ? data.includes : [],
      at: row.updated_at,
    };
  }
  return out;
}

/**
 * デプロイ待ちのタスクと、残っている面・コミット。
 * tasks_status の索引で待ちのタスクだけを読み、成果物は artifacts_task の索引でそのタスクの分だけ読む
 */
async function waitingTasks(db: D1Database) {
  const tasks = await db
    .prepare(
      "SELECT id, title FROM tasks WHERE status = 'deploy_waiting' ORDER BY updated_at LIMIT 100",
    )
    .all<{ id: string; title: string }>();
  if (tasks.results.length === 0) return [];
  const deployed = await readDeployments(db);
  const ids = tasks.results.map((t) => t.id);
  const artifacts = await db
    .prepare(
      `SELECT task_id, data FROM artifacts WHERE kind = 'commit' AND task_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .bind(...ids)
    .all<{ task_id: string; data: string }>();
  const byTask = new Map<string, DeployCommit[]>();
  for (const a of artifacts.results) {
    const commit = deployCommitOf(a.data);
    if (!commit) continue;
    byTask.set(a.task_id, [...(byTask.get(a.task_id) ?? []), commit]);
  }
  // 一度含まれた面は、記録が置き換わっても残りとして出さない (events_task の索引で待ちのタスクの分だけ)
  const satisfiedRows = await db
    .prepare(
      `SELECT task_id, payload FROM events WHERE type = 'deploy.satisfied' AND task_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .bind(...ids)
    .all<{ task_id: string; payload: string }>();
  const satisfied = new Map<string, Set<string>>();
  for (const row of satisfiedRows.results) {
    const payload = parseJson<{ sha?: string; surfaces?: string[] }>(row.payload, {});
    if (!payload.sha) continue;
    const key = `${row.task_id}:${payload.sha}`;
    satisfied.set(key, new Set([...(satisfied.get(key) ?? []), ...(payload.surfaces ?? [])]));
  }
  return tasks.results.map((task) => {
    const commits = (byTask.get(task.id) ?? []).map((commit) => ({
      sha: commit.sha,
      // 面の判定ができなかったコミット。git を持つ側が分類し直す目印
      ...(commit.surfaces === null ? { unclassified: true } : {}),
      // 判定できなかったコミット (surfaces: null) は両面待ちとして出す
      surfaces: (commit.surfaces ?? [...DEPLOY_SURFACE_NAMES]).filter(
        (surface) =>
          !deployed[surface]?.includes.includes(commit.sha) &&
          !satisfied.get(`${task.id}:${commit.sha}`)?.has(surface),
      ),
    }));
    const surfaces = DEPLOY_SURFACE_NAMES.filter((surface) =>
      commits.some((c) => c.surfaces.includes(surface)),
    );
    return { task_id: task.id, title: task.title, surfaces, commits };
  });
}

export function deploymentRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/deploys", async (c) => {
    const deployed = await readDeployments(c.env.DB);
    return c.json({
      deployed: Object.fromEntries(
        Object.entries(deployed).map(([surface, d]) => [surface, { sha: d.sha, at: d.at }]),
      ),
      waiting: await waitingTasks(c.env.DB),
    });
  });

  app.post("/deploys", async (c) => {
    const db = c.env.DB;
    const input = deploymentRecordSchema.parse(await c.req.json());
    const ref = `deployment:${input.surface}`;
    const includes = [...new Set(input.includes.map((sha) => sha.toLowerCase()))].sort();
    const existing = await db
      .prepare("SELECT id, data FROM artifacts WHERE kind = 'deployment' AND ref = ?")
      .bind(ref)
      .first<{ id: string; data: string }>();
    const prev = existing ? parseJson<DeploymentData>(existing.data, {}) : {};
    const prevIncludes = [...new Set(prev.includes ?? [])].sort();
    if (
      existing &&
      prev.sha === input.sha.toLowerCase() &&
      prevIncludes.join() === includes.join()
    ) {
      return c.json({
        surface: input.surface,
        sha: input.sha,
        changed: false,
        waiting: await waitingTasks(db),
      });
    }
    const ts = now();
    const data = stringifyJson({ sha: input.sha.toLowerCase(), includes });
    if (existing) {
      await db
        .prepare("UPDATE artifacts SET data = ?, updated_at = ? WHERE id = ?")
        .bind(data, ts, existing.id)
        .run();
    } else {
      await db
        .prepare(
          "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'deployment', ?, NULL, ?, ?, ?)",
        )
        .bind(generateId("artifact"), ref, data, ts, ts)
        .run();
    }
    await addEvent(db, {}, "deploy.recorded", {
      surface: input.surface,
      sha: input.sha.toLowerCase(),
      includes,
    });
    // 決め直すのは、デプロイ待ちのタスクと、旧・新の記録が含むコミットを持つタスクだけ。
    // 前者は tasks_status、後者は artifacts_deploy_sha の索引で引く
    const candidates = new Set<string>();
    const waiting = await db
      .prepare("SELECT id FROM tasks WHERE status = 'deploy_waiting' LIMIT 100")
      .all<{ id: string }>();
    for (const t of waiting.results) candidates.add(t.id);
    const touched = [...new Set([...prevIncludes, ...includes])];
    if (touched.length > 0) {
      const rows = await db
        .prepare(
          `SELECT DISTINCT task_id FROM artifacts INDEXED BY artifacts_deploy_sha WHERE kind = 'commit' AND task_id IS NOT NULL AND json_extract(data, '$.deploy.sha') IN (${touched.map(() => "?").join(", ")})`,
        )
        .bind(...touched)
        .all<{ task_id: string }>();
      for (const r of rows.results) candidates.add(r.task_id);
    }
    for (const taskId of candidates) await recomputeTaskState(c.env, taskId);
    return c.json({
      surface: input.surface,
      sha: input.sha,
      changed: true,
      waiting: await waitingTasks(db),
    });
  });

  return app;
}
