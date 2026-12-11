import type { Caps } from "./caps.js";
import { HubRequestError, hubGet } from "./hub-client.js";

// 人間の許可なく Conductor が始めてよいのは quartetto の改善だけ
export const SELF_STARTABLE_PROJECTS: readonly string[] = ["quartetto"];

const MESSAGE_ID = /\bcon_[0-9a-f]{16}\b/g;

interface OriginTaskView {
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

/**
 * quartetto 以外のプロジェクトで Worker を付けるとき、タスクが Hub にある人間の発言に結びつくかを確かめる。
 * 結びつかなければ断る理由を返す
 */
export async function humanOriginRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  projectId: string,
  taskId: string | null,
): Promise<string | null> {
  if (SELF_STARTABLE_PROJECTS.includes(projectId)) return null;
  const refusal = `${projectId} は quartetto の改善ではないので、人間が頼んだ作業にしか Worker を付けません。頼んだ人間の Console の発言の id（con_…）をタスクの notes か data.human_message_id に書いてから付けてください。人間が頼んでいない作業なら、始めずに判断のカードで聞いてください`;
  if (!taskId) return refusal;
  const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`)) as OriginTaskView;
  for (const id of humanMessageIdsOf(task)) {
    try {
      await hubGet(fetch, hubUrl, `/v1/console/messages/${id}`);
      return null;
    } catch (err) {
      if (!(err instanceof HubRequestError && err.status === 404)) throw err;
    }
  }
  return refusal;
}
