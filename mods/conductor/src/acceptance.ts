// 症状の受け取り (docs/design/task-state.md 2.2)。挙げた画像を Conductor が報告の後に実際に Read したかを確かめてから Hub へ送る
import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { Caps } from "./caps.js";
import { HubRequestError, hubGet, hubPost } from "./hub-client.js";
import { toToolResult } from "./tools.js";

const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const VIEWED_MAX = 300;

// Conductor のメインのループが Read した画像のパスと、最後に読んだ時刻 (ms)
const viewed = new Map<string, number>();

/** Read の呼び出しを受けて、画像なら見た記録に足す。サブエージェントの Read は Conductor が見たことにならないので呼ばない */
export function recordViewedRead(input: Record<string, unknown>, atMs: number): void {
  const path = input.file_path;
  if (typeof path !== "string" || !IMAGE_RE.test(path)) return;
  viewed.delete(path);
  viewed.set(path, atMs);
  while (viewed.size > VIEWED_MAX) {
    const oldest = viewed.keys().next().value;
    if (oldest === undefined) break;
    viewed.delete(oldest);
  }
}

export function clearViewedForTest(): void {
  viewed.clear();
}

export const ACCEPT_TOOLS = [
  {
    name: "qt_task_accept",
    description:
      "Worker の済みの報告を、タスクの症状 (人間の言った原文) 1件ずつに判定を付けて受け取る (POST /v1/tasks/:id/acceptances)。症状のあるタスクは、これで受け取るまで完了にならず、qt_exec_close・qt_work_end (finished) も断られる。checks には取り下げていない症状のすべてについて、判定 (fixed・remains)・見た画像の絶対パス (報告の後に Read で開いたもの。動画は数えない)・その症状の場面のコマ (例: 傾け f56・f72) を書く。1件でも remains なら受け取らず、残る症状の原文が返るので、その原文を写して qt_exec_send で差し戻す",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", pattern: "^tsk_[0-9a-f]{16}$" },
        lease_id: { type: "string", pattern: "^lse_[0-9a-f]{16}$" },
        checks: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              symptom_id: { type: "string", pattern: "^sym_[0-9a-f]{16}$" },
              verdict: { type: "string", enum: ["fixed", "remains"] },
              images: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
              frames: { type: "string", minLength: 1 },
              note: { type: "string", minLength: 1 },
            },
            required: ["symptom_id", "verdict", "images", "frames"],
            additionalProperties: false,
          },
        },
      },
      required: ["task_id", "checks"],
      additionalProperties: false,
    },
  },
] as const;

export function isAcceptToolName(name: string): boolean {
  return ACCEPT_TOOLS.some((t) => t.name === name);
}

interface TaskView {
  project_id?: string;
  artifacts?: { kind?: string }[];
  symptoms?: { id: string; words: string }[];
  leases?: { acquired_at?: string }[];
  recent_events?: {
    type?: string;
    lease_id?: string | null;
    created_at?: string;
    payload?: { state?: string; deliverables?: unknown };
  }[];
}

/** 済みの報告の成果物。写していない古い出来事は null (見る物があったものとして扱う) */
function deliverablesOf(payload: { deliverables?: unknown } | undefined) {
  const d = payload?.deliverables;
  return Array.isArray(d) ? (d as { kind?: unknown; ref?: unknown }[]) : null;
}

/**
 * 最後に Worker が済みを報告した時刻。報告が見当たらなければ最後に作業を渡した時刻 (Conductor 自身の作業など)。
 * 成果物がコミット・PR だけで、どれも前の報告に出ていた報告 (表だけの報告など) は、見る物が変わらないので数えない
 */
export function lastReportAt(task: TaskView): number {
  const finished = (task.recent_events ?? [])
    .filter((e) => e.type === "worker.status" && e.payload?.state === "finished")
    .map((e) => ({ at: Date.parse(e.created_at ?? ""), deliverables: deliverablesOf(e.payload) }))
    .sort((a, b) => a.at - b.at);
  const seenRefs = new Set<unknown>();
  const reports: number[] = [];
  for (const r of finished) {
    const nothingNew =
      r.deliverables !== null &&
      r.deliverables.length > 0 &&
      r.deliverables.every((d) => (d.kind === "commit" || d.kind === "pr") && seenRefs.has(d.ref));
    if (!nothingNew) reports.push(r.at);
    for (const d of r.deliverables ?? []) seenRefs.add(d.ref);
  }
  const acquired = (task.leases ?? []).map((l) => Date.parse(l.acquired_at ?? ""));
  const candidates = [...reports, ...acquired].filter((t) => Number.isFinite(t));
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

/**
 * 症状のあるタスクを、最後の報告の後に受け取らないまま済みとして閉じようとしたら理由を返す。
 * leaseId を渡したときは、その Worker が済みを報告した場合だけ見る (済む前に止めて閉じるのは完了にならないため)
 */
export async function acceptanceRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  taskId: string,
  leaseId?: string,
): Promise<string | null> {
  const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`)) as TaskView;
  const open = task.symptoms ?? [];
  if (open.length === 0) return null;
  const events = task.recent_events ?? [];
  if (
    leaseId !== undefined &&
    !events.some(
      (e) =>
        e.type === "worker.status" && e.lease_id === leaseId && e.payload?.state === "finished",
    )
  ) {
    return null;
  }
  const since = lastReportAt(task);
  const judgedAfter = (type: string) =>
    events.some((e) => e.type === type && Date.parse(e.created_at ?? "") >= since);
  if (judgedAfter("task.accepted")) return null;
  if (judgedAfter("task.acceptance_failed")) {
    return "最後の報告は qt_task_accept で差し戻し済みで、症状が残っているので済みとして閉じられません。同じ Worker に続けさせるなら qt_exec_send で残る点を送り、Worker を替えるなら qt_exec_cancel で返してから別の Worker を付けてください";
  }
  return `このタスクには人間の言った症状が ${open.length} 件あり、最後の報告の後に受け取っていません。それぞれの場面のコマを見て qt_task_accept で受け取ってから閉じてください: ${open
    .map((s) => `${s.id}「${s.words}」`)
    .join(" / ")}`;
}

/** Worker の済みの報告で起こすときに足す文。症状の原文を1件ずつ並べ、場面のコマを見て受け取るよう促す */
export function acceptanceDetail(
  symptoms: readonly { id: string; words: string; scene?: string | null }[],
): string {
  if (symptoms.length === 0) return "";
  const items = symptoms.map(
    (s, i) => `(${i + 1}) ${s.id}「${s.words}」${s.scene ? `（場面: ${s.scene}）` : ""}`,
  );
  return `：受け取る前に、人間の言った症状 ${symptoms.length} 件をそれぞれの場面のコマの一覧画像で見て、qt_task_accept で 1 件ずつ判定を付ける。${items.join(" ")}`;
}

/** タスクの症状を引いて acceptanceDetail を返す。引けなければ足さない (起こしそのものは止めない) */
export async function symptomsDetail(
  fetch: Caps["fetch"],
  hubUrl: string,
  taskId: string,
): Promise<string> {
  const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`).catch(() => null)) as
    | (TaskView & { symptoms?: { id: string; words: string; scene?: string | null }[] })
    | null;
  return acceptanceDetail(task?.symptoms ?? []);
}

/** 人間が動画で見て判断するプロジェクト (config.deliverable_view が video) で、見られる成果物が無いまま受け取ろうとしたら理由を返す */
export async function viewableDeliverableRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  task: TaskView,
): Promise<string | null> {
  if (!task.project_id) return null;
  const project = (await hubGet(fetch, hubUrl, `/v1/projects/${task.project_id}`)) as {
    config?: { deliverable_view?: unknown };
  };
  if (project.config?.deliverable_view !== "video") return null;
  if ((task.artifacts ?? []).some((a) => a.kind === "doc" || a.kind === "video")) return null;
  return "このプロジェクトの成果物は人間が動画で見て判断します。コミットの URL だけでは Console の成果物から動画が開けないので、その版の録画を載せたページ (進捗のページの #clip の位置) を qt_artifact_upsert で kind: doc としてこのタスクに付けてから呼び直してください";
}

export async function runAcceptTool(
  caps: Caps,
  hubUrl: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const errors = validateJsonSchema(ACCEPT_TOOLS[0].inputSchema as unknown as JsonSchema, input);
  if (errors.length > 0)
    return { error: { code: "validation_failed", message: errors.join("; ") } };
  try {
    const taskId = String(input.task_id);
    const task = (await hubGet(caps.fetch, hubUrl, `/v1/tasks/${taskId}`)) as TaskView;
    const since = lastReportAt(task);
    const checks = (Array.isArray(input.checks) ? input.checks : []) as { images?: string[] }[];
    const unseen = [
      ...new Set(
        checks
          .flatMap((c) => c.images ?? [])
          .filter((p) => !IMAGE_RE.test(p) || (viewed.get(p) ?? -1) < since),
      ),
    ];
    if (unseen.length > 0) {
      throw new HubRequestError(
        400,
        "validation_failed",
        `最後の報告の後に Read で開いていない画像があります。その症状の場面のコマの一覧画像を Read で見てから呼び直してください (動画は数えません): ${unseen.join(", ")}`,
      );
    }
    const allFixed = (input.checks as { verdict?: string }[]).every((c) => c.verdict === "fixed");
    const unviewable = allFixed ? await viewableDeliverableRefusal(caps.fetch, hubUrl, task) : null;
    if (unviewable) throw new HubRequestError(400, "validation_failed", unviewable);
    const out = (await hubPost(
      caps.fetch,
      hubUrl,
      `/v1/tasks/${taskId}/acceptances`,
      input.lease_id
        ? { lease_id: input.lease_id, checks: input.checks }
        : { checks: input.checks },
    )) as { accepted?: boolean; remaining?: { words: string }[] };
    if (out.accepted === false) {
      return {
        ...out,
        next: "受け取っていません。remaining の原文をそのまま差し戻しの指示書に写し、qt_exec_send で同じ lease に送ってください",
      };
    }
    return out;
  } catch (err) {
    return toToolResult(err);
  }
}
