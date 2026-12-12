export interface AgendaStaleRef {
  id: string;
  state: string;
}

/** stale_refs のある agenda の項に添える1行。無ければ空 */
export function staleAgendaNote(staleRefs: readonly AgendaStaleRef[] | undefined): string {
  if (!staleRefs?.length) return "";
  const parts = staleRefs.map((r) =>
    r.id.startsWith("lse_") && r.state === "released"
      ? `${r.id} は閉じた`
      : `${r.id} は ${r.state}`,
  );
  return `古い可能性：${parts.join("・")}。見直して消すか書き直す`;
}
