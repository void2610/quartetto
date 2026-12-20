import { HUMAN_ARTIFACT_KINDS } from "@quartetto/core/pure/artifact-view";
import { HUMAN_DONE_KIND } from "@quartetto/core/pure/deliverable";
import { QT_REPORT_STATUSES, WORKER_TEXT_ARTIFACT_KIND } from "@quartetto/core/pure/report";
import { z } from "zod";
import { parseJson } from "./db/helpers.js";
import type { Env } from "./env.js";
import type { McpPrincipal } from "./mcp-oauth.js";
import { PR_STATES, type VerifyData, isVerifyBranch, verifyStatusOf } from "./routes/github.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const headSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const count = z.number().int().min(1).max(50).default(20);
const seq = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const number = z.number().int().positive().max(2147483647);
const projectId = { type: "string" };
const limit = { type: "integer", minimum: 1, maximum: 50, default: 20 };
const scope = z.object({ project_id: id }).strict();
const schema = (properties: object, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const definitions = {
  list_project_reviews: {
    description:
      "List recent observed pull requests for an authorized project's registered repository.",
    inputSchema: schema(
      { project_id: projectId, limit, state: { type: "string", enum: PR_STATES } },
      ["project_id"],
    ),
  },
  get_pr_check_status: {
    description:
      "Read review state and the exact observed PR head's stored verify CI status. No GitHub request is made.",
    inputSchema: schema(
      {
        project_id: projectId,
        pr_number: { type: "integer", minimum: 1 },
        expected_head_sha: { type: "string" },
      },
      ["project_id", "pr_number"],
    ),
  },
  get_task_result_metadata: {
    description:
      "Read the task outcome, latest Worker attempt and user-facing deliverable metadata. For worker_text metadata use list_task_artifacts. No contents, paths or URLs.",
    inputSchema: schema({ project_id: projectId, task_id: { type: "string" }, limit }, [
      "project_id",
      "task_id",
    ]),
  },
  list_task_activity: {
    description:
      "Read the newest eligible task lifecycle events, or page backward using next_before_event_seq. No internal payloads.",
    inputSchema: schema(
      {
        project_id: projectId,
        task_id: { type: "string" },
        limit,
        before_event_seq: { type: "integer", minimum: 1 },
      },
      ["project_id", "task_id"],
    ),
  },
} as const;
type Name = keyof typeof definitions;
export const reviewReadTools = Object.entries(definitions).map(([name, value]) => ({
  name,
  ...value,
  annotations: { readOnlyHint: true, openWorldHint: false },
}));
export function isReviewReadTool(name: string): name is Name {
  return Object.hasOwn(definitions, name);
}

type Result = { data: object } | { error: "denied" | "not_found" };
const repoName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const checkState = z.enum(PR_STATES);
type PrRow = {
  ref: string;
  task_id: string | null;
  state: string | null;
  head: string | null;
  draft: boolean | number | null;
  ci: string | null;
  ci_head: string | null;
  ci_observed_at: string | null;
  updated_at: string;
};
function reviewMetadata(repo: string, pr: PrRow) {
  const state = checkState.safeParse(pr.state);
  const sha = headSha.safeParse(pr.head);
  const index = number.safeParse(Number(pr.ref.slice(repo.length + 1)));
  return index.success
    ? {
        pr_number: index.data,
        task_id: pr.task_id,
        review_state: state.success ? state.data : "unknown",
        head_sha: sha.success ? sha.data : null,
        draft: pr.draft === 1 || pr.draft === true,
        observed_at: pr.updated_at,
      }
    : null;
}
const eligiblePrs = `SELECT a.ref,a.task_id,a.state,a.updated_at,
  json_extract(a.data,'$.head_sha') AS head,json_extract(a.data,'$.draft') AS draft,
  json_extract(a.data,'$.ci') AS ci,json_extract(a.data,'$.ci_head_sha') AS ci_head,
  json_extract(a.data,'$.ci_observed_at') AS ci_observed_at
  FROM artifacts a LEFT JOIN tasks t ON t.id=a.task_id
  WHERE a.kind='pr' AND json_valid(a.data) AND json_extract(a.data,'$.repo')=? COLLATE NOCASE
  AND (a.task_id IS NULL OR t.project_id=?)
  AND (json_extract(a.data,'$.project_id') IS NULL OR json_extract(a.data,'$.project_id')=?)
  AND substr(a.ref,1,length(?)+1)=?||'#' COLLATE NOCASE
  AND length(substr(a.ref,length(?)+2)) BETWEEN 1 AND 10
  AND substr(a.ref,length(?)+2) NOT GLOB '*[^0-9]*'`;
const activityTypes = [
  "task.status",
  "lease.acquired",
  "lease.released",
  "worker.status",
  "pr.ci",
  "pr.reconciled",
] as const;
const artifactKinds = new Set([
  ...HUMAN_ARTIFACT_KINDS,
  WORKER_TEXT_ARTIFACT_KIND,
  HUMAN_DONE_KIND,
  "verify_check",
  "organizer_run",
  "deployment",
]);
const artifactStates = new Set([
  "open",
  "ci_failing",
  "changes_requested",
  "approved",
  "merged",
  "closed",
  "done",
  "pending",
  "passed",
  "failed",
  "superseded",
]);

// 登録 API の kind と state は自由記述。メタデータ経由で本文や URL を返さない。
export function mcpArtifactFields({ kind, state }: { kind: string; state: string | null }) {
  return {
    kind: artifactKinds.has(kind) ? kind : "other",
    state: state && artifactStates.has(state) ? state : null,
  };
}

const leaseStatuses = ["queued", "starting", "running", "held", "failed", "finished"] as const;

export async function readReviewMetadata(
  env: Env,
  owner: McpPrincipal,
  name: Name,
  args: unknown,
): Promise<Result> {
  const input =
    name === "list_project_reviews"
      ? scope.extend({ limit: count, state: checkState.optional() }).strict().parse(args)
      : name === "get_pr_check_status"
        ? scope
            .extend({ pr_number: number, expected_head_sha: headSha.optional() })
            .strict()
            .parse(args)
        : name === "list_task_activity"
          ? scope
              .extend({ task_id: id, limit: count, before_event_seq: seq.optional() })
              .strict()
              .parse(args)
          : scope.extend({ task_id: id, limit: count }).strict().parse(args);
  const project = input.project_id;
  if (!owner.projects.includes(project) || !owner.review_read_projects?.includes(project))
    return { error: "denied" };
  const configured = await env.DB.prepare(
    "SELECT repo FROM projects WHERE id=? AND status='active'",
  )
    .bind(project)
    .first<{ repo: string | null }>();
  if (!configured) return { error: "denied" };
  if (name === "list_project_reviews") {
    const request = scope
      .extend({ limit: count, state: checkState.optional() })
      .strict()
      .parse(args);
    const repo = configured.repo;
    if (!repo || !repoName.test(repo)) return { data: { project_id: project, reviews: [] } };
    const { results } = await env.DB.prepare(`${eligiblePrs} AND (? IS NULL OR a.state=?)
      ORDER BY a.updated_at DESC,a.id DESC LIMIT ?`)
      .bind(
        repo,
        project,
        project,
        repo,
        repo,
        repo,
        repo,
        request.state ?? null,
        request.state ?? null,
        request.limit,
      )
      .all<PrRow>();
    return {
      data: {
        project_id: project,
        reviews: results.flatMap((row) => reviewMetadata(repo, row) ?? []),
      },
    };
  }
  if ("pr_number" in input) {
    const repo = configured.repo;
    if (!repo || !repoName.test(repo)) return { error: "not_found" };
    const row = await env.DB.prepare(`${eligiblePrs} AND a.ref=? COLLATE NOCASE`)
      .bind(repo, project, project, repo, repo, repo, repo, `${repo}#${input.pr_number}`)
      .first<PrRow>();
    if (!row) return { error: "not_found" };
    const review = reviewMetadata(repo, row);
    if (!review) return { error: "not_found" };
    const changed =
      input.expected_head_sha !== undefined && review.head_sha !== input.expected_head_sha;
    const observedCi =
      !changed &&
      review.head_sha &&
      review.head_sha === row.ci_head &&
      (row.ci === "pending" || row.ci === "passed" || row.ci === "failed")
        ? row.ci
        : "unknown";
    let status: "unknown" | "pending" | "passed" | "failed" = "unknown";
    let checked_at: string | null = null;
    if (!changed && review.head_sha) {
      // Same persisted record as /v1/ci/verify. Verify the writer's structured identity as well as its storage key.
      const verify = await env.DB.prepare(
        "SELECT data,updated_at FROM artifacts WHERE kind='verify_check' AND ref=? COLLATE NOCASE",
      )
        .bind(`${repo}@${review.head_sha}`)
        .first<{ data: string; updated_at: string }>();
      const data = verify ? parseJson<Partial<VerifyData>>(verify.data, {}) : null;
      if (
        verify &&
        typeof data?.repo === "string" &&
        data.repo.toLowerCase() === repo.toLowerCase() &&
        data.sha === review.head_sha &&
        isVerifyBranch(data.branch) &&
        review.head_sha.startsWith(data.branch?.slice(7) ?? "invalid")
      ) {
        const jobs = Array.isArray(data.jobs)
          ? data.jobs.flatMap((job) =>
              job && typeof job.name === "string" && typeof job.status === "string"
                ? [
                    {
                      name: job.name,
                      status: job.status,
                      conclusion: typeof job.conclusion === "string" ? job.conclusion : null,
                      title: "",
                      summary: "",
                      text: "",
                      url: "",
                    },
                  ]
                : [],
            )
          : [];
        ({ status } = verifyStatusOf(jobs, { suiteConclusion: data.suite_conclusion }));
        checked_at = verify.updated_at;
      }
    }
    return {
      data: {
        project_id: project,
        ...review,
        expected_head_matches: input.expected_head_sha === undefined ? null : !changed,
        verification: { status, checked_at },
        pr_ci: {
          status: observedCi,
          checked_at: observedCi === "unknown" ? null : row.ci_observed_at,
        },
      },
    };
  }
  if (!("task_id" in input)) return { error: "not_found" };
  const task = await env.DB.prepare(
    "SELECT status,updated_at FROM tasks WHERE id=? AND project_id=?",
  )
    .bind(input.task_id, project)
    .first<{ status: string; updated_at: string }>();
  if (!task) return { error: "not_found" };
  const base = { project_id: project, task_id: input.task_id };
  if (name === "list_task_activity") {
    const request = scope
      .extend({ task_id: id, limit: count, before_event_seq: seq.optional() })
      .strict()
      .parse(args);
    const { results } =
      await env.DB.prepare(`SELECT seq AS event_seq,type,lease_id,created_at FROM events WHERE task_id=?
      AND type IN (SELECT value FROM json_each(?)) AND seq<? ORDER BY seq DESC LIMIT ?`)
        .bind(
          input.task_id,
          JSON.stringify(activityTypes),
          request.before_event_seq ?? Number.MAX_SAFE_INTEGER,
          request.limit + 1,
        )
        .all<{ event_seq: number; type: string; lease_id: string | null; created_at: string }>();
    const page = results.slice(0, request.limit);
    return {
      data: {
        ...base,
        activity: page,
        next_before_event_seq:
          results.length > request.limit ? (page.at(-1)?.event_seq ?? null) : null,
      },
    };
  }

  // Console と同じく、同じミリ秒に再試行した場合は後から登録された起動依頼を採用する。
  const current =
    await env.DB.prepare(`SELECT s.status,s.updated_at,s.lease_id,l.acquired_at AS lease_created,
    json_extract(s.result,'$.status') AS report_status FROM worker_starts s
    LEFT JOIN leases l ON l.id=s.lease_id AND l.task_id=s.task_id AND l.project_id=?
    WHERE s.task_id=? ORDER BY s.created_at DESC,s.rowid DESC LIMIT 1`)
      .bind(project, input.task_id)
      .first<{
        status: string;
        updated_at: string;
        lease_id: string | null;
        lease_created: string | null;
        report_status: string | null;
      }>();
  const { results } =
    await env.DB.prepare(`SELECT id AS artifact_id,kind,state,lease_id,created_at,updated_at
    FROM artifacts WHERE task_id=? AND kind IN (SELECT value FROM json_each(?))
    ORDER BY updated_at DESC,id DESC LIMIT ?`)
      .bind(input.task_id, JSON.stringify(HUMAN_ARTIFACT_KINDS), input.limit)
      .all<{
        artifact_id: string;
        kind: string;
        state: string | null;
        lease_id: string | null;
        created_at: string;
        updated_at: string;
      }>();
  return {
    data: {
      ...base,
      task_status: task.status,
      updated_at: task.updated_at,
      worker_result: current
        ? {
            worker_status: leaseStatuses.find((value) => value === current.status) ?? null,
            report_status:
              QT_REPORT_STATUSES.find((value) => value === current.report_status) ?? null,
            updated_at: current.updated_at,
          }
        : null,
      artifacts: results.map(({ lease_id, ...artifact }) => ({
        ...artifact,
        ...mcpArtifactFields(artifact),
        association:
          lease_id &&
          current?.lease_id === lease_id &&
          current.lease_created &&
          artifact.created_at >= current.lease_created
            ? "current_lease"
            : "task_history",
      })),
    },
  };
}
