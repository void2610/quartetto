import { generateId } from "@quartetto/core";
import { isServiceOnlyUrl } from "@quartetto/core/pure/deliverable";
import {
  WORKER_TEXT_ARTIFACT_EVENT,
  WORKER_TEXT_ARTIFACT_KIND,
  validateQtReport,
} from "@quartetto/core/pure/report";
import { z } from "zod";
import { artifactInsert } from "./db/artifact-insert.js";

const documents = z.array(z.unknown()).max(32);
const documentRef = z.object({ kind: z.literal("doc"), ref: z.string() }).strict();

/** Only direct, supported published documents are eligible without repository/CI checks. */
function directDoc(ref: string) {
  if (ref.length > 2048 || isServiceOnlyUrl(ref)) return false;
  try {
    const url = new URL(ref);
    if (
      url.href !== ref ||
      (url.origin !== "https://claude.ai" && url.origin !== "https://muse.ai") ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      ref.endsWith("?") ||
      ref.endsWith("#")
    )
      return false;
    if (url.origin === "https://claude.ai")
      return /^\/artifact\/[a-zA-Z0-9_-]+$/.test(url.pathname);
    return /^\/files\/(?:[a-zA-Z0-9_-]+\/){0,8}[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{1,8}$/.test(
      url.pathname,
    );
  } catch {
    return false;
  }
}

export function runnerDocumentStatements(
  db: D1Database,
  report: Record<string, unknown> | null | undefined,
  originalInput: string,
  taskId: string,
  projectId: string,
  leaseId: string,
  at: string,
  condition: string,
  params: (string | number)[],
) {
  if (report?.status !== "done") return [];
  const candidates = documents.safeParse(report.artifacts);
  const guard = {
    where: `${condition} AND EXISTS (
      SELECT 1 FROM leases l JOIN tasks t ON t.id=l.task_id
      WHERE l.id=? AND l.task_id=? AND l.project_id=? AND t.project_id=l.project_id
      AND l.status='active' AND t.status NOT IN ('done','cancelled')
    )`,
    binds: [...params, leaseId, taskId, projectId],
  };
  const written = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  const validReport = validateQtReport(report);
  if (
    validReport?.text_artifact &&
    validReport.task_id === taskId &&
    validReport.lease_id === leaseId
  ) {
    const id = generateId("artifact");
    statements.push(
      artifactInsert(
        db,
        {
          id,
          taskId,
          leaseId,
          kind: WORKER_TEXT_ARTIFACT_KIND,
          ref: id,
          state: null,
          data: JSON.stringify({ text: validReport.text_artifact }),
          at,
        },
        guard,
      ),
      db
        .prepare(`INSERT INTO events(task_id,lease_id,type,payload,created_at)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM artifacts WHERE id=?)`)
        .bind(
          taskId,
          leaseId,
          WORKER_TEXT_ARTIFACT_EVENT,
          JSON.stringify({ artifact_id: id }),
          at,
          id,
        ),
    );
  }
  for (const candidate of candidates.success ? candidates.data : []) {
    // Code changes, check runs and PRs keep the dedicated artifact/deployment/review paths.
    const parsed = documentRef.safeParse(candidate);
    if (!parsed.success) continue;
    const { kind, ref } = parsed.data;
    if (!directDoc(ref) || originalInput.includes(ref) || written.has(ref)) continue;
    written.add(ref);
    const id = generateId("artifact");
    statements.push(
      artifactInsert(db, { id, taskId, leaseId, kind, ref, state: null, data: "{}", at }, guard),
      db
        .prepare(`INSERT INTO events(task_id,lease_id,type,payload,created_at)
        SELECT ?,?,'artifact',?,? WHERE EXISTS(SELECT 1 FROM artifacts WHERE id=?)`)
        .bind(taskId, leaseId, JSON.stringify({ kind, ref, from: null, to: null }), at, id),
    );
  }
  return statements;
}
