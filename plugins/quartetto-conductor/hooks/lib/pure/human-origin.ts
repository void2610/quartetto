// 人間の依頼に結び付けずに始められるのは Quartetto 自身の改善だけ。
export const SELF_STARTABLE_PROJECTS: readonly string[] = ["quartetto"];

const MESSAGE_ID = /\bcon_[0-9a-f]{16}\b/g;

export interface OriginTaskView {
  notes?: string | null;
  data?: { human_message_id?: unknown } | null;
  symptoms?: { message_id?: string | null }[];
}

/** タスクが書いている人間の発言の id (notes の con_…・data.human_message_id・症状の出どころ) */
export function humanMessageIdsOf(task: OriginTaskView): string[] {
  const ids = new Set<string>();
  for (const m of (task.notes ?? "").matchAll(MESSAGE_ID)) ids.add(m[0]);
  const fromData = task.data?.human_message_id;
  if (typeof fromData === "string" && /^con_[0-9a-f]{16}$/.test(fromData)) ids.add(fromData);
  for (const s of task.symptoms ?? []) if (s.message_id) ids.add(s.message_id);
  return [...ids];
}

export function originMessage(projectId: string) {
  return `${projectId} では人間が頼んだ作業にだけ Worker を割り当てます。Console の発言 ID（con_…）をタスクのメモか data.human_message_id に指定してください。依頼がない場合は「確認事項」で判断を仰いでください`;
}
