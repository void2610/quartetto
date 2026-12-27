// GitHub webhook の受信と PR の状態決定。
// HUB_TOKEN の認証は通さず、X-Hub-Signature-256 で検証する (app.ts で前に登録)。
import { generateId } from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import {
  type CheckSuiteSummary,
  fetchCommitCheckSuites,
  fetchPullRequests,
  fetchSuiteCheckRuns,
  redeliverFailedDeliveries,
} from "../github-app.js";
import { recomputeTaskState } from "../task-state.js";

export const PR_STATES = [
  "open",
  "ci_failing",
  "changes_requested",
  "approved",
  "merged",
  "closed",
] as const;
export type PrStateName = (typeof PR_STATES)[number];

const HANDLED_EVENTS = new Set([
  "pull_request",
  "pull_request_review",
  "check_suite",
  "check_run",
  "status",
  "repository",
  "installation_repositories",
]);

const ACTION_FILTERS: Record<string, Set<string>> = {
  pull_request: new Set([
    "opened",
    "reopened",
    "synchronize",
    "ready_for_review",
    "converted_to_draft",
    "edited",
    "closed",
  ]),
  pull_request_review: new Set(["submitted", "dismissed"]),
  check_suite: new Set(["completed"]),
  check_run: new Set(["created", "requested", "rerequested", "in_progress", "completed"]),
  repository: new Set([
    "archived",
    "unarchived",
    "renamed",
    "transferred",
    "deleted",
    "publicized",
    "privatized",
    "edited",
  ]),
  installation_repositories: new Set(["added", "removed"]),
};

const SECRET_PATTERNS = [
  "GITHUB_TOKEN",
  "ghp_",
  "gho_",
  "sk-",
  "AKIA",
  "-----BEGIN",
  "xoxb-",
  "xoxp-",
];

/** 本文は先頭500文字だけ。秘密らしい行は落とし、長いときは末尾に省略記号を付ける */
export function summarizeBody(body: string | null | undefined): string {
  if (!body) return "";
  const kept = body
    .split("\n")
    .filter((line) => !SECRET_PATTERNS.some((pattern) => line.includes(pattern)));
  const text = kept.join("\n");
  if (text.length > 500) return `${text.slice(0, 500)}…（省略）`;
  return text;
}

export type PrEventInput =
  | { kind: "pull_request"; action: string; merged?: boolean }
  | { kind: "review"; action: string; reviewState?: string }
  | { kind: "check_suite"; conclusion?: string }
  | { kind: "status"; state?: string };

const CI_FAILURE_CONCLUSIONS = new Set([
  "failure",
  "error",
  "cancelled",
  "timed_out",
  "action_required",
  "stale",
  "neutral",
]);

/** いまの head の CI の結果。作業パネルのレビュー待ちの状態に使う (core の prReviewStatus) */
export type PrCi = "pending" | "passed" | "failed";

/** コミットの check suite をすべて見て CI 全体の結果を決める。走らせる中身の無い suite (ほかの App のもの) は queued のまま残るので数えない */
export function ciFromSuites(suites: readonly CheckSuiteSummary[]): PrCi {
  const counted = suites.filter((s) => (s.latest_check_runs_count ?? 1) > 0);
  if (counted.some((s) => s.conclusion !== null && CI_FAILURE_CONCLUSIONS.has(s.conclusion))) {
    return "failed";
  }
  if (counted.some((s) => s.status !== "completed")) return "pending";
  return "passed";
}

/** CI の出来事から、いまの head の CI の結果を決める。決まらない出来事 (skipped など) は null */
export function ciFromCheck(ev: PrEventInput): PrCi | null {
  if (ev.kind === "check_suite") {
    if (ev.conclusion === "success") return "passed";
    if (ev.conclusion && CI_FAILURE_CONCLUSIONS.has(ev.conclusion)) return "failed";
    return null;
  }
  if (ev.kind === "status") {
    if (ev.state === "success") return "passed";
    if (ev.state === "failure" || ev.state === "error") return "failed";
    if (ev.state === "pending") return "pending";
  }
  return null;
}

/** G-11 の CI verify: 1つの段 (job) の結果。name はワークフローの job 名 (いまは段を step にまとめた job `verify` の1つ) */
export interface VerifyJob {
  name: string;
  status: string;
  conclusion: string | null;
  title: string;
  summary: string;
  text: string;
  url: string;
}

export interface VerifyData {
  repo: string;
  sha: string;
  branch: string;
  jobs: VerifyJob[];
  /** GitHub Actions の check_suite の結論。段の一覧が読めないときも全体の結果を決めるため */
  suite_conclusion?: string | null;
}

export type VerifyStatus = "pending" | "passed" | "failed";

/** verify/<sha> のブランチか (G-11 の一時ブランチだけを記録する) */
export function isVerifyBranch(branch: string | undefined): boolean {
  return typeof branch === "string" && /^verify\/[0-9a-f]{7,64}$/.test(branch);
}

/** 段の集まりから全体の結果を決める。通過は集約 job (verify) の成功でだけ認める */
export function verifyStatusOf(
  jobs: readonly VerifyJob[],
  opts: { suiteConclusion?: string | null; repo?: string; sha?: string } = {},
): {
  status: VerifyStatus;
  stage: string;
  tail: string;
} {
  const failed = jobs.find(
    (j) =>
      j.status === "completed" && j.conclusion !== null && CI_FAILURE_CONCLUSIONS.has(j.conclusion),
  );
  if (failed) {
    const output = (failed.text || failed.summary || failed.title).split("\n").slice(-5).join("\n");
    // output の無い段でも落ちた場所へ辿れるよう、job の URL を末尾の代わりにする
    const tail =
      output ||
      failed.url ||
      `https://github.com/${opts.repo ?? ""}/commit/${opts.sha ?? ""}/checks で段を見る`;
    return { status: "failed", stage: failed.name, tail };
  }
  const aggregate = jobs.find((j) => j.name === "verify");
  if (aggregate?.status === "completed" && aggregate.conclusion === "success") {
    return { status: "passed", stage: "", tail: "" };
  }
  // 段の一覧が読めないときも全体を決めるため、check_suite の結論で判定する
  if (opts.suiteConclusion === "success") return { status: "passed", stage: "", tail: "" };
  if (opts.suiteConclusion && CI_FAILURE_CONCLUSIONS.has(opts.suiteConclusion)) {
    return {
      status: "failed",
      stage: "",
      tail: `https://github.com/${opts.repo ?? ""}/commit/${opts.sha ?? ""}/checks で段を見る`,
    };
  }
  return { status: "pending", stage: "", tail: "" };
}

/** check_run の出来事を verify の記録 (artifact kind=verify_check、ref=<repo>@<sha>) に足す */
async function upsertVerifyJob(
  db: D1Database,
  repo: string,
  sha: string,
  branch: string,
  job: VerifyJob,
): Promise<void> {
  const ref = `${repo}@${sha}`;
  const existing = await db
    .prepare("SELECT * FROM artifacts WHERE kind = 'verify_check' AND ref = ?")
    .bind(ref)
    .first<ArtifactRow>();
  const ts = now();
  if (existing) {
    const prev = parseJson<VerifyData>(existing.data, { repo, sha, branch, jobs: [] });
    const jobs = [...prev.jobs.filter((j) => j.name !== job.name), job];
    const { status } = verifyStatusOf(jobs, {
      suiteConclusion: prev.suite_conclusion,
      repo,
      sha,
    });
    await db
      .prepare("UPDATE artifacts SET state = ?, data = ?, updated_at = ? WHERE id = ?")
      .bind(status, stringifyJson({ ...prev, repo, sha, branch, jobs }), ts, existing.id)
      .run();
    return;
  }
  const { status } = verifyStatusOf([job]);
  await db
    .prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'verify_check', ?, ?, ?, ?, ?)",
    )
    .bind(
      generateId("artifact"),
      ref,
      status,
      stringifyJson({ repo, sha, branch, jobs: [job] }),
      ts,
      ts,
    )
    .run();
}

/** GitHub Actions の check_suite の結論と段の一覧を、verify の記録の同じ行に書く */
async function upsertVerifySuite(
  db: D1Database,
  repo: string,
  sha: string,
  branch: string,
  conclusion: string | null,
  jobs: VerifyJob[] | null,
): Promise<void> {
  const ref = `${repo}@${sha}`;
  const existing = await db
    .prepare("SELECT * FROM artifacts WHERE kind = 'verify_check' AND ref = ?")
    .bind(ref)
    .first<ArtifactRow>();
  const ts = now();
  if (existing) {
    const prev = parseJson<VerifyData>(existing.data, { repo, sha, branch, jobs: [] });
    // 段の一覧が読めないときに記録済みの段を消さないため、空なら前の jobs を残す
    const nextJobs = jobs && jobs.length > 0 ? jobs : prev.jobs;
    const { status } = verifyStatusOf(nextJobs, { suiteConclusion: conclusion, repo, sha });
    await db
      .prepare("UPDATE artifacts SET state = ?, data = ?, updated_at = ? WHERE id = ?")
      .bind(
        status,
        stringifyJson({ ...prev, repo, sha, branch, jobs: nextJobs, suite_conclusion: conclusion }),
        ts,
        existing.id,
      )
      .run();
    return;
  }
  const nextJobs = jobs ?? [];
  const { status } = verifyStatusOf(nextJobs, { suiteConclusion: conclusion, repo, sha });
  await db
    .prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'verify_check', ?, ?, ?, ?, ?)",
    )
    .bind(
      generateId("artifact"),
      ref,
      status,
      stringifyJson({ repo, sha, branch, jobs: nextJobs, suite_conclusion: conclusion }),
      ts,
      ts,
    )
    .run();
}

/** イベントから PR の次の state を決める。merged / closed は synchronize 以外で動かない */
export function nextPrState(current: PrStateName | null, ev: PrEventInput): PrStateName {
  const base: PrStateName = current ?? "open";
  if (current === "merged" || current === "closed") {
    return ev.kind === "pull_request" && ev.action === "synchronize" ? "open" : current;
  }
  switch (ev.kind) {
    case "pull_request":
      if (["opened", "reopened", "synchronize", "ready_for_review"].includes(ev.action)) {
        return "open";
      }
      if (ev.action === "closed") return ev.merged ? "merged" : "closed";
      return base; // edited は state を変えない
    case "review":
      if (ev.action === "submitted") {
        if (ev.reviewState === "approved") return "approved";
        if (ev.reviewState === "changes_requested") return "changes_requested";
        return base;
      }
      if (ev.action === "dismissed") {
        return current === "changes_requested" ? "open" : base;
      }
      return base;
    case "check_suite":
      if (ev.conclusion === "success") return current === "ci_failing" ? "open" : base;
      if (ev.conclusion && CI_FAILURE_CONCLUSIONS.has(ev.conclusion)) {
        return current === "open" || current === "approved" ? "ci_failing" : base;
      }
      return base;
    case "status":
      if (ev.state === "success") return current === "ci_failing" ? "open" : base;
      if (ev.state === "failure" || ev.state === "error") {
        return current === "open" || current === "approved" ? "ci_failing" : base;
      }
      return base;
  }
}

async function hmacSha256Hex(secret: string, body: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return new Uint8Array(signature);
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** 定数時間の比較 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a[i % a.length] ?? 0) ^ (b[i % b.length] ?? 0);
  }
  return diff === 0;
}

export async function verifyWebhookSignature(
  secret: string,
  body: string,
  header: string | null,
): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const given = hexToBytes(header.slice("sha256=".length));
  if (!given) return false;
  const expected = await hmacSha256Hex(secret, body);
  return constantTimeEqual(expected, given);
}

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj {
  return typeof value === "object" && value !== null ? (value as Obj) : {};
}
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function asNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

interface ArtifactRow {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  state: string | null;
  data: string;
  synced_at: string | null;
}

interface PrData {
  repo: string;
  number: number;
  title: string;
  body: string;
  branch: string;
  head_sha: string;
  url: string;
  /** 結びつくプロジェクト (projects.id)。webhook が作る artifact にも持たせる */
  project_id?: string;
  draft?: boolean;
  /** いまの head の CI。CI の無いリポジトリでは null のまま */
  ci?: PrCi | null;
  /** Present only when the signed CI event named the current persisted PR head. */
  ci_head_sha?: string | null;
  ci_observed_at?: string | null;
  /** 最後に GitHub と突き合わせた時刻。data ではなく artifacts.synced_at 列に持つ */
  synced_at?: string;
  /** Hub が head のブランチから自動で結んだ task_id。利用者が付け替えると task_id と食い違い、再び結ばない */
  auto_linked_task?: string;
}

const WORK_BRANCH_RE = /^work\/(tsk_[0-9a-f]{16})(?:-.*)?$/;

/** work/tsk_<16桁の16進> のブランチから task_id を取る。後ろの -<lease の頭> などは無視する */
export function taskIdFromBranch(branch: string | undefined): string | null {
  return branch ? (WORK_BRANCH_RE.exec(branch)?.[1] ?? null) : null;
}

/** ブランチに結ぶタスクと lease を探す。タスクが Hub に無ければ null、lease が無ければ lease_id だけ null */
async function resolveBranchLink(
  db: D1Database,
  branch: string | undefined,
): Promise<{ taskId: string; leaseId: string | null } | null> {
  const taskId = taskIdFromBranch(branch);
  if (!taskId) return null;
  const task = await db.prepare("SELECT id FROM tasks WHERE id = ?").bind(taskId).first();
  if (!task) return null;
  const { results } = await db
    .prepare(
      "SELECT id, external_ref FROM leases WHERE task_id = ? AND status = 'active' ORDER BY acquired_at DESC",
    )
    .bind(taskId)
    .all<{ id: string; external_ref: string }>();
  const byBranch = results.find(
    (l) => parseJson<{ brief_branch?: string }>(l.external_ref, {}).brief_branch === branch,
  );
  return { taskId, leaseId: (byBranch ?? results[0])?.id ?? null };
}

/** PR の artifact を作成または更新する。head のブランチが work/tsk_… ならタスクと lease に結ぶ。利用者が付け替えたものは触らない */
async function upsertPrArtifact(
  env: Env,
  ref: string,
  state: PrStateName,
  data: Partial<PrData>,
): Promise<void> {
  const db = env.DB;
  const existing = await db
    .prepare("SELECT * FROM artifacts WHERE kind = 'pr' AND ref = ?")
    .bind(ref)
    .first<ArtifactRow>();
  const ts = now();
  if (existing) {
    const prev = parseJson<PrData>(existing.data, {} as PrData);
    const merged = { ...prev, ...data };
    const syncedAt = data.synced_at ?? null;
    merged.synced_at = undefined;
    if (data.ci_head_sha && data.ci_head_sha === merged.head_sha) merged.ci_observed_at = ts;
    else if (data.ci !== undefined || (data.head_sha && data.head_sha !== prev.head_sha)) {
      merged.ci_head_sha = null;
      merged.ci_observed_at = null;
    }
    // 未結合か、Hub が結んだままのとき (利用者が付け替えていない) だけ、いまの head のブランチで結ぶ
    let taskId = existing.task_id;
    let leaseId = existing.lease_id;
    let linked = false;
    if (
      data.branch !== undefined &&
      (!existing.task_id || existing.task_id === prev.auto_linked_task)
    ) {
      const link = await resolveBranchLink(db, merged.branch);
      if (link) {
        // active な lease が見つからないとき (Worker が終わって返した後など) は、同じタスクの lease_id を残す
        const nextLease = link.leaseId ?? (link.taskId === taskId ? leaseId : null);
        if (link.taskId !== taskId || nextLease !== leaseId) {
          linked = link.taskId !== taskId;
          taskId = link.taskId;
          leaseId = nextLease;
          merged.auto_linked_task = link.taskId;
        }
      }
    }
    const stripTimes = (value: Partial<PrData>) => {
      const { ci_observed_at: _observed, synced_at: _synced, ...rest } = value;
      return stringifyJson(rest);
    };
    if (
      existing.state !== state ||
      taskId !== existing.task_id ||
      leaseId !== existing.lease_id ||
      stripTimes(merged) !== stripTimes(prev) ||
      // CI の結果が同じでも、観測時刻が無い状態からは必ず書く
      (!prev.ci_observed_at && merged.ci_observed_at)
    )
      await db
        .prepare(
          "UPDATE artifacts SET state = ?, data = ?, task_id = ?, lease_id = ?, updated_at = ?, synced_at = COALESCE(?, synced_at) WHERE id = ?",
        )
        .bind(state, stringifyJson(merged), taskId, leaseId, ts, syncedAt, existing.id)
        .run();
    else if (syncedAt && syncedAt !== existing.synced_at)
      await db
        .prepare("UPDATE artifacts SET synced_at = ? WHERE id = ?")
        .bind(syncedAt, existing.id)
        .run();
    existing.task_id = taskId;
    existing.lease_id = leaseId;
    // レビューの無いリポジトリではマージ可の合図は CI の通過だけで、状態 (open) は変わらないので別に出す
    if (data.ci === "passed" && prev.ci !== "passed") {
      await addEvent(db, { taskId: existing.task_id, leaseId: existing.lease_id }, "pr.ci", {
        ref,
        ci: "passed",
        state,
      });
    }
    if (existing.state !== state || linked) {
      await addEvent(db, { taskId, leaseId }, "artifact", {
        kind: "pr",
        ref,
        from: linked ? null : existing.state,
        to: state,
      });
      await recomputeTaskState(env, taskId);
    }
    return;
  }
  const link = await resolveBranchLink(db, data.branch);
  const { synced_at: syncedAt, ...rest } = data;
  const row: Partial<PrData> = link ? { ...rest, auto_linked_task: link.taskId } : rest;
  await db
    .prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at, synced_at) VALUES (?, ?, ?, 'pr', ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      generateId("artifact"),
      link?.taskId ?? null,
      link?.leaseId ?? null,
      ref,
      state,
      stringifyJson(row),
      ts,
      ts,
      syncedAt ?? null,
    )
    .run();
  await addEvent(db, { taskId: link?.taskId ?? null, leaseId: link?.leaseId ?? null }, "artifact", {
    kind: "pr",
    ref,
    from: null,
    to: state,
  });
  if (link) await recomputeTaskState(env, link.taskId);
}

async function findProjectByRepo(
  db: D1Database,
  repo: string,
): Promise<{ id: string; repo: string; status: string } | null> {
  return db
    .prepare("SELECT id, repo, status FROM projects WHERE repo = ?")
    .bind(repo)
    .first<{ id: string; repo: string; status: string }>();
}

function asLogin(value: unknown): string {
  if (typeof value === "string") return value;
  return asString(asObj(value).login);
}

/**
 * 照合キー。renamed と transferred では projects の repo が変更前の名前のままなので、
 * changes.repository.name.from と changes.owner.from から変更前の full_name も候補に入れる。
 */
export function repoCandidates(payload: Obj): string[] {
  const repository = asObj(payload.repository);
  const fullName = asString(repository.full_name);
  const owner = asString(asObj(repository.owner).login);
  const name = asString(repository.name);
  const changes = asObj(payload.changes);
  const oldName = asString(asObj(asObj(changes.repository).name).from);
  const oldOwner = asLogin(asObj(changes.owner).from);
  const candidates = new Set<string>();
  if (fullName) candidates.add(fullName);
  if (owner && oldName) candidates.add(`${owner}/${oldName}`);
  if (oldOwner && name) candidates.add(`${oldOwner}/${name}`);
  if (oldOwner && oldName) candidates.add(`${oldOwner}/${oldName}`);
  return [...candidates];
}

/** 候補の名前のどれかで projects に登録されたリポジトリを探す (status は問わない) */
async function findProjectByAnyName(
  db: D1Database,
  candidates: string[],
): Promise<{ id: string; repo: string; status: string } | null> {
  for (const candidate of candidates) {
    const project = await findProjectByRepo(db, candidate);
    if (project) return project;
  }
  return null;
}

function prDataFromPayload(repo: string, pr: Obj, projectId: string | undefined): PrData {
  const head = asObj(pr.head);
  return {
    repo,
    number: asNumber(pr.number) ?? 0,
    title: asString(pr.title),
    body: summarizeBody(typeof pr.body === "string" ? pr.body : null),
    branch: asString(head.ref),
    head_sha: asString(head.sha),
    url: asString(pr.html_url),
    ...(projectId ? { project_id: projectId } : {}),
    draft: pr.draft === true,
  };
}

/** そのリポジトリで CI の結果を受けたことがあるか。無いリポジトリの PR を「実行中」のままにしない */
async function repoHasCi(db: D1Database, repo: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS one FROM artifacts WHERE kind = 'pr' AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.ci') IN ('passed', 'failed') LIMIT 1",
    )
    .bind(repo)
    .first<{ one: number }>();
  return row !== null;
}

// head が動く出来事。CI がやり直しになる
const HEAD_MOVING_ACTIONS = new Set(["opened", "reopened", "synchronize"]);

export function githubRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.all("/github/webhook", async (c) => {
    // POST 以外は 405
    if (c.req.method !== "POST") {
      return c.json(
        { error: { code: "method_not_allowed", message: "POST only", details: {} } },
        405,
      );
    }
    // 形式の検査
    const contentType = c.req.header("Content-Type") ?? "";
    if (!contentType.includes("application/json")) {
      return c.json(
        {
          error: {
            code: "unsupported_media_type",
            message: "application/json required",
            details: {},
          },
        },
        415,
      );
    }
    const rawBody = await c.req.text();
    if (rawBody.length > 1_000_000) {
      return c.json(
        { error: { code: "payload_too_large", message: "body exceeds 1MB", details: {} } },
        413,
      );
    }
    // 署名が合わなければ 401 で、何も書かない
    const secret = c.env.GITHUB_WEBHOOK_SECRET;
    if (
      !secret ||
      !(await verifyWebhookSignature(secret, rawBody, c.req.header("X-Hub-Signature-256") ?? null))
    ) {
      return c.json(
        { error: { code: "unauthorized", message: "invalid signature", details: {} } },
        401,
      );
    }
    let payload: Obj;
    try {
      payload = asObj(JSON.parse(rawBody));
    } catch {
      return c.json(
        { error: { code: "validation_failed", message: "body is not JSON", details: {} } },
        400,
      );
    }
    const event = c.req.header("X-GitHub-Event") ?? "";
    if (!HANDLED_EVENTS.has(event)) return c.json({ ok: true, ignored: "event_type" }, 200);
    // 何も書かない配信は、重複防止の登録もせずに返す
    const action = asString(payload.action);
    const filter = ACTION_FILTERS[event];
    if (event === "status") {
      if (!["success", "failure", "error"].includes(asString(payload.state)))
        return c.json({ ok: true, ignored: "status_state" }, 202);
    } else if (filter && !filter.has(action)) {
      return c.json({ ok: true, ignored: "action" }, 202);
    }
    if (event === "check_run") {
      const run = asObj(payload.check_run);
      if (!isVerifyBranch(asString(asObj(run.check_suite).head_branch)) || !asString(run.head_sha))
        return c.json({ ok: true, ignored: "not_verify" }, 202);
    }

    // 配信 ID を記録の前に登録し、同じ配信を2度処理しない
    const deliveryId = c.req.header("X-GitHub-Delivery");
    if (deliveryId) {
      const registered = await c.env.DB.prepare(
        "INSERT OR IGNORE INTO github_deliveries (delivery_id, event, received_at) VALUES (?, ?, ?)",
      )
        .bind(deliveryId, event, now())
        .run();
      if ((registered.meta.changes ?? 0) === 0) return c.json({ ok: true, duplicate: true }, 202);
    }

    // 処理に失敗した配信は登録を取り消し、再送で拾えるようにする。
    // 登録自体は処理の前に行い、並行する重複配信は引き続き捨てる
    try {
      const db = c.env.DB;
      const repository = asObj(payload.repository);
      const repoFullName = asString(repository.full_name);

      // GitHub 側の変化はイベントとして書くだけで、projects は変えない。
      // 書くのは projects に登録されたリポジトリ (status は問わない) だけ
      if (event === "repository") {
        const matched = await findProjectByAnyName(db, repoCandidates(payload));
        if (!matched) return c.json({ ok: true, ignored: "repo_not_registered" }, 202);
        await addEvent(db, { taskId: null, leaseId: null }, "project.repo_changed", {
          event,
          action,
          repo: matched.repo,
          project_id: matched.id,
          from: matched.repo,
          to: repoFullName || matched.repo,
          repo_id: asNumber(repository.id),
        });
        return c.json({ ok: true }, 202);
      }

      if (event === "installation_repositories") {
        // ペイロードに repository は無く、対象は repositories_added / repositories_removed の配列
        let recorded = 0;
        const lists: [string, string][] = [
          ["repositories_added", "added"],
          ["repositories_removed", "removed"],
        ];
        for (const [key, listAction] of lists) {
          const list = Array.isArray(payload[key]) ? (payload[key] as unknown[]) : [];
          for (const item of list) {
            const repoObj = asObj(item);
            const fullName = asString(repoObj.full_name);
            if (!fullName) continue;
            const project = await findProjectByRepo(db, fullName);
            if (!project) continue;
            await addEvent(db, { taskId: null, leaseId: null }, "project.repo_changed", {
              event,
              action: listAction,
              repo: fullName,
              project_id: project.id,
              repo_id: asNumber(repoObj.id),
            });
            recorded++;
          }
        }
        return c.json({ ok: true, recorded }, 202);
      }

      // projects に status=active で登録されたリポジトリだけ扱う
      const project = repoFullName ? await findProjectByRepo(db, repoFullName) : null;
      const active = project?.status === "active" ? project : null;
      const isPrEvent = event === "pull_request" || event === "pull_request_review";
      if (!active && !isPrEvent) return c.json({ ok: true, ignored: "repo_not_registered" }, 202);

      if (isPrEvent) {
        const pr = asObj(payload.pull_request);
        const number = asNumber(pr.number);
        if (number === null) return c.json({ ok: true, ignored: "no_pr" }, 202);
        const ref = `${repoFullName}#${number}`;
        const existing = await db
          .prepare("SELECT state FROM artifacts WHERE kind = 'pr' AND ref = ?")
          .bind(ref)
          .first<{ state: string | null }>();
        // 共通のパッケージなど登録の無いリポジトリでも、タスクに結んだ PR (artifact があるもの) は状態を追う
        if (!active && !existing) return c.json({ ok: true, ignored: "repo_not_registered" }, 202);
        const current = (existing?.state as PrStateName | null) ?? null;
        const ev: PrEventInput =
          event === "pull_request"
            ? { kind: "pull_request", action, merged: pr.merged === true }
            : {
                kind: "review",
                action,
                reviewState: asString(asObj(payload.review).state),
              };
        const next = nextPrState(current, ev);
        const data: Partial<PrData> = prDataFromPayload(repoFullName, pr, active?.id);
        if (event === "pull_request" && HEAD_MOVING_ACTIONS.has(action)) {
          data.ci = (await repoHasCi(db, repoFullName)) ? "pending" : null;
        }
        await upsertPrArtifact(c.env, ref, next, data);
        return c.json({ ok: true }, 202);
      }

      if (event === "check_run") {
        // G-11: PR の無い verify/<sha> の結果も sha で記録する。対象外のブランチは何も書かない
        const run = asObj(payload.check_run);
        const branch = asString(asObj(run.check_suite).head_branch);
        const sha = asString(run.head_sha);
        if (!isVerifyBranch(branch) || !sha)
          return c.json({ ok: true, ignored: "not_verify" }, 202);
        const output = asObj(run.output);
        await upsertVerifyJob(db, repoFullName, sha, branch, {
          name: asString(run.name),
          status: asString(run.status),
          conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
          title: asString(output.title),
          summary: summarizeBody(typeof output.summary === "string" ? output.summary : null),
          // 末尾が deny の本文に要るので、秘密らしい行を落としてから後ろ 2000 文字を残す
          text:
            typeof output.text === "string"
              ? output.text
                  .split("\n")
                  .filter((line) => !SECRET_PATTERNS.some((p) => line.includes(p)))
                  .join("\n")
                  .slice(-2000)
              : "",
          url: asString(run.html_url),
        });
        return c.json({ ok: true }, 202);
      }

      if (event === "check_suite" || event === "status") {
        const installationId = asNumber(asObj(payload.installation).id);
        // G-11: GitHub Actions の check_suite (completed) で verify/<sha> の全体と段の一覧を記録する
        if (event === "check_suite") {
          const suite0 = asObj(payload.check_suite);
          const branch0 = asString(suite0.head_branch);
          const sha0 = asString(suite0.head_sha);
          if (
            isVerifyBranch(branch0) &&
            sha0 &&
            asString(asObj(suite0.app).slug) === "github-actions"
          ) {
            const suiteId = asNumber(suite0.id);
            // 段の一覧は suite の完了を合図に1回だけ読み、読めなければ全体の結果だけを書く
            const runs =
              suiteId !== null && installationId !== null
                ? await fetchSuiteCheckRuns(
                    c.env,
                    (url, init) => fetch(url, init),
                    repoFullName,
                    suiteId,
                    installationId,
                  )
                : null;
            const jobs: VerifyJob[] | null =
              runs && runs.length > 0
                ? runs.map((run) => ({
                    name: run.name ?? "",
                    status: run.status ?? "",
                    conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
                    title: run.output?.title ?? "",
                    summary: summarizeBody(run.output?.summary),
                    // 末尾が deny の本文に要るので、秘密らしい行を落としてから後ろ 2000 文字を残す
                    text:
                      typeof run.output?.text === "string"
                        ? run.output.text
                            .split("\n")
                            .filter((line) => !SECRET_PATTERNS.some((p) => line.includes(p)))
                            .join("\n")
                            .slice(-2000)
                        : "",
                    url: run.html_url ?? "",
                  }))
                : null;
            await upsertVerifySuite(
              db,
              repoFullName,
              sha0,
              branch0,
              typeof suite0.conclusion === "string" ? suite0.conclusion : null,
              jobs,
            );
          }
        }
        // head の SHA が属するオープン PR に結びつける
        const refs = new Set<string>();
        if (event === "check_suite") {
          const suite = asObj(payload.check_suite);
          const linked = Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
          for (const item of linked) {
            const n = asNumber(asObj(item).number);
            if (n !== null) refs.add(`${repoFullName}#${n}`);
          }
          if (refs.size === 0) {
            const sha = asString(suite.head_sha);
            if (sha) {
              const { results } = await db
                .prepare(
                  "SELECT ref FROM artifacts WHERE kind = 'pr' AND json_extract(data, '$.head_sha') = ? AND json_extract(data, '$.repo') = ? AND state NOT IN ('merged', 'closed')",
                )
                .bind(sha, repoFullName)
                .all<{ ref: string }>();
              for (const row of results) refs.add(row.ref);
            }
          }
        } else {
          const sha = asString(payload.sha);
          if (sha) {
            const { results } = await db
              .prepare(
                "SELECT ref FROM artifacts WHERE kind = 'pr' AND json_extract(data, '$.head_sha') = ? AND json_extract(data, '$.repo') = ? AND state NOT IN ('merged', 'closed')",
              )
              .bind(sha, repoFullName)
              .all<{ ref: string }>();
            for (const row of results) refs.add(row.ref);
          }
        }
        const eventSha =
          event === "check_suite"
            ? asString(asObj(payload.check_suite).head_sha)
            : asString(payload.sha);
        // 1つの suite の成功だけでは、ほかの workflow が走っている途中でも通ったことになるので、コミットの suite をすべて見て決め直す
        let suitesCi: PrCi | null = null;
        if (
          event === "check_suite" &&
          eventSha &&
          installationId !== null &&
          asString(asObj(payload.check_suite).conclusion) === "success"
        ) {
          const suites = await fetchCommitCheckSuites(
            c.env,
            (url, init) => fetch(url, init),
            repoFullName,
            eventSha,
            installationId,
          ).catch(() => null);
          if (suites) suitesCi = ciFromSuites(suites);
        }
        for (const ref of refs) {
          const existing = await db
            .prepare("SELECT state, data FROM artifacts WHERE kind = 'pr' AND ref = ?")
            .bind(ref)
            .first<{ state: string | null; data: string }>();
          if (!existing) continue;
          const current = (existing.state as PrStateName | null) ?? null;
          const ev: PrEventInput =
            event === "check_suite"
              ? { kind: "check_suite", conclusion: asString(asObj(payload.check_suite).conclusion) }
              : { kind: "status", state: asString(payload.state) };
          const prev = parseJson<Partial<PrData>>(existing.data, {});
          // 古い head の CI の結果で、いまの head の状態と CI を上書きしない
          const sameHead = !eventSha || !prev.head_sha || eventSha === prev.head_sha;
          const next = sameHead || current === null ? nextPrState(current, ev) : current;
          const ci = sameHead ? (suitesCi ?? ciFromCheck(ev)) : null;
          // 状態の更新に合わせて project_id も補う (利用者が先に作った artifact 用)
          const exactCiHead =
            ci !== null &&
            eventSha &&
            eventSha === prev.head_sha &&
            /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(eventSha)
              ? eventSha
              : null;
          if (
            next !== current ||
            (ci !== null && (ci !== prev.ci || (exactCiHead && prev.ci_head_sha !== exactCiHead)))
          ) {
            await upsertPrArtifact(c.env, ref, next, {
              ...(active ? { project_id: active.id } : {}),
              ...(ci !== null ? { ci, ci_head_sha: exactCiHead } : {}),
            });
          }
        }
        return c.json({ ok: true }, 202);
      }

      return c.json({ ok: true, ignored: "unhandled" }, 202);
    } catch (err) {
      if (deliveryId) {
        try {
          await c.env.DB.prepare("DELETE FROM github_deliveries WHERE delivery_id = ?")
            .bind(deliveryId)
            .run();
        } catch {
          // 登録の取り消し自体の失敗は元のエラーを優先する
        }
      }
      throw err;
    }
  });

  return app;
}

/** 1回の定期処理で GitHub と突き合わせる PR の数。D1 の読み取りと GitHub の API の回数を抑える */
export const RECONCILE_BATCH = 5;

/**
 * merged・closed でない PR を、最後に確かめた時刻の古い順に数件だけ GitHub から取り直し、
 * 食い違えば書き直す (取りこぼした webhook の穴埋め)。合っている PR は synced_at 列だけを更新する
 */
/** data に repo・number が無い PR (利用者が ref だけで足したもの) は、ref の「owner/repo#番号」から読む */
export function prKeyOf(
  ref: string,
  data: Partial<PrData>,
): { repo: string; number: number } | null {
  if (data.repo && typeof data.number === "number") return { repo: data.repo, number: data.number };
  const m = ref.match(/^([^/#\s]+\/[^/#\s]+)#(\d+)$/);
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : null;
}

export async function reconcilePrs(
  env: Env,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  batch = RECONCILE_BATCH,
): Promise<{ checked: number; corrected: number }> {
  const db = env.DB;
  // artifacts_kind_state の範囲で、COALESCE(state, 'open') NOT IN ('merged', 'closed') と同じ行を読む
  const { results } = await db
    .prepare(
      `SELECT id, ref, state, data, synced_at FROM artifacts
       WHERE (kind = 'pr' AND state IS NULL) OR (kind = 'pr' AND state < 'closed')
         OR (kind = 'pr' AND state > 'closed' AND state < 'merged')
         OR (kind = 'pr' AND state > 'merged')`,
    )
    .all<{
      id: string;
      ref: string;
      state: string | null;
      data: string;
      synced_at: string | null;
    }>();
  const rows = results
    .map((r) => {
      const prev = parseJson<Partial<PrData>>(r.data, {});
      // 列へ移す前の data に残った時刻も、順番の判断では同じ物として読む
      return {
        ...r,
        synced_at: r.synced_at ?? prev.synced_at ?? null,
        prev: { ...prev, ...prKeyOf(r.ref, prev) },
      };
    })
    .filter((r) => r.prev.repo && typeof r.prev.number === "number")
    // 直近30分に確かめた PR は、synced_at の書き直しだけになるので候補から外す
    .filter((r) => !r.synced_at || Date.parse(r.synced_at) < Date.now() - 30 * 60_000)
    .sort((a, b) => (a.synced_at ?? "").localeCompare(b.synced_at ?? ""))
    .slice(0, batch);
  const byRepo = new Map<string, typeof rows>();
  for (const row of rows) {
    const repo = row.prev.repo as string;
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), row]);
  }
  let checked = 0;
  let corrected = 0;
  for (const [repo, group] of byRepo) {
    const pulls = await fetchPullRequests(
      env,
      fetchFn,
      repo,
      group.map((r) => r.prev.number as number),
    ).catch(() => null);
    if (!pulls) continue;
    for (const row of group) {
      const pull = pulls.get(row.prev.number as number);
      const ts = now();
      checked++;
      if (!pull) {
        // 読めない PR も確かめた扱いにして、同じ PR が毎回先頭に居座らないようにする
        await db.prepare("UPDATE artifacts SET synced_at = ? WHERE id = ?").bind(ts, row.id).run();
        continue;
      }
      const current = (row.state as PrStateName | null) ?? null;
      let next: PrStateName = current ?? "open";
      const fields: Partial<PrData> = { synced_at: ts };
      if (pull.state === "closed") {
        next = nextPrState(current, {
          kind: "pull_request",
          action: "closed",
          merged: pull.merged,
        });
      } else if (pull.head_sha && pull.head_sha !== row.prev.head_sha) {
        // head が動いていた (synchronize の取りこぼし)。CI は取り直しになる
        next = nextPrState(current, { kind: "pull_request", action: "synchronize" });
        fields.ci = (await repoHasCi(db, repo)) ? "pending" : null;
      }
      const wanted: Partial<PrData> = {
        ...fields,
        repo,
        number: row.prev.number as number,
        draft: pull.draft,
        ...(pull.title ? { title: pull.title } : {}),
        ...(pull.head_sha ? { head_sha: pull.head_sha } : {}),
        ...(pull.url ? { url: pull.url } : {}),
      };
      const changed =
        next !== current ||
        wanted.draft !== (row.prev.draft === true) ||
        (wanted.title !== undefined && wanted.title !== row.prev.title) ||
        (wanted.head_sha !== undefined && wanted.head_sha !== row.prev.head_sha);
      if (!changed) {
        // 合っている PR は updated_at を動かさず、確かめた時刻だけ残す
        await db.prepare("UPDATE artifacts SET synced_at = ? WHERE id = ?").bind(ts, row.id).run();
        continue;
      }
      await upsertPrArtifact(env, row.ref, next, wanted);
      if (next !== current) {
        const task = await db
          .prepare("SELECT task_id, lease_id FROM artifacts WHERE id = ?")
          .bind(row.id)
          .first<{ task_id: string | null; lease_id: string | null }>();
        await addEvent(
          db,
          { taskId: task?.task_id ?? null, leaseId: task?.lease_id ?? null },
          "pr.reconciled",
          { ref: row.ref, from: current, to: next },
        );
      }
      corrected++;
    }
  }
  return { checked, corrected };
}

/** Cron Trigger のハンドラー */
export async function handleScheduled(
  _event: unknown,
  env: Env,
  ctx: { waitUntil: (promise: Promise<unknown>) => void },
): Promise<void> {
  const fetchFn = (url: string, init?: RequestInit) => fetch(url, init);
  ctx.waitUntil(
    redeliverFailedDeliveries(env, fetchFn)
      .then(() => undefined)
      .catch(() => undefined),
  );
  ctx.waitUntil(
    reconcilePrs(env, fetchFn)
      .then(() => undefined)
      .catch(() => undefined),
  );
}
