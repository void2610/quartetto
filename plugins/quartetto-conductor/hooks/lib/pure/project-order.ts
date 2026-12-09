// Console の左の一覧のプロジェクトの並び。隠したプロジェクトは並びの位置を保ち、見えている行どうしだけを入れ替える

/** 隠したものを除いた並び */
export function visibleProjectIds(
  allIds: readonly string[],
  hiddenIds: ReadonlySet<string>,
): string[] {
  return allIds.filter((id) => !hiddenIds.has(id));
}

/**
 * 見えている行の新しい並びを、隠したものの位置を保ったまま全件の並びへ戻す。
 * Hub の reorderProjects は渡した分だけを 10, 20, 30… に振り直すので、隠したものも含めて渡す
 */
export function mergeVisibleProjectOrder(
  allIds: readonly string[],
  hiddenIds: ReadonlySet<string>,
  visibleNext: readonly string[],
): string[] {
  const visible = visibleProjectIds(allIds, hiddenIds);
  const known = new Set(visible);
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const id of visibleNext) {
    if (known.has(id) && !seen.has(id)) {
      queue.push(id);
      seen.add(id);
    }
  }
  for (const id of visible) if (!seen.has(id)) queue.push(id);
  let k = 0;
  return allIds.map((id) => (hiddenIds.has(id) ? id : (queue[k++] as string)));
}

/** 見えている行どうしで id を1つ上 (-1) か下 (1) へ動かした全件の並び。動かせなければ null */
export function moveVisibleProject(
  allIds: readonly string[],
  hiddenIds: ReadonlySet<string>,
  id: string,
  dir: -1 | 1,
): string[] | null {
  const visible = visibleProjectIds(allIds, hiddenIds);
  const i = visible.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= visible.length) return null;
  const next = [...visible];
  next[i] = visible[j] as string;
  next[j] = id;
  return mergeVisibleProjectOrder(allIds, hiddenIds, next);
}
