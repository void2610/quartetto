interface ArtifactInsert {
  id: string;
  taskId: string | null;
  leaseId: string | null;
  kind: string;
  ref: string;
  state: string | null;
  data: string;
  at: string;
}

/** The canonical row insert. Runner terminal reports can compose an ownership guard in their batch. */
export function artifactInsert(
  db: D1Database,
  row: ArtifactInsert,
  guard?: { where: string; binds: unknown[] },
) {
  const columns = "(id, task_id, lease_id, kind, ref, state, data, created_at, updated_at)";
  const base = `INSERT INTO artifacts ${columns}`;
  const query = guard
    ? `${base} SELECT ?,?,?,?,?,?,?,?,? WHERE (${guard.where})
        AND NOT EXISTS (SELECT 1 FROM artifacts WHERE ref=?)
        ON CONFLICT(kind, ref) DO NOTHING`
    : `${base} VALUES (?,?,?,?,?,?,?,?,?)`;
  return db
    .prepare(query)
    .bind(
      row.id,
      row.taskId,
      row.leaseId,
      row.kind,
      row.ref,
      row.state,
      row.data,
      row.at,
      row.at,
      ...(guard ? [...guard.binds, row.ref] : []),
    );
}
