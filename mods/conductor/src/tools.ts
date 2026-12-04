// Hub ツールの定義と実行 (7.4)。登録と呼び出しの受け付けは register.ts が行い、
// ここは定義表と、名前を受けて Hub を叩く実行だけを持つ。
// 入力スキーマは @quartetto/core の pure/json-schemas.ts と同じにし、応答は Hub の JSON をそのまま返す。
import { validateHumanAction } from "@quartetto/core/pure/console";
import {
  type JsonSchema,
  toolInputSchemas,
  validateJsonSchema,
} from "@quartetto/core/pure/json-schemas";
import type { HubFetch, ProcessRun } from "./caps.js";
import { attachmentsFromToolInput, extractImageMarkers } from "./console-images.js";
import { HubRequestError, hubGet, hubPatch, hubPost, hubPut } from "./hub-client.js";

type ToolInput = Record<string, unknown>;

interface ToolSpec {
  name: string;
  description: string;
  schema: JsonSchema;
  run: (
    fetch: HubFetch,
    hubUrl: string,
    input: ToolInput,
    toolUseId?: string,
    processRun?: ProcessRun,
  ) => Promise<unknown>;
}

function withId(schema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: { id: { type: "string", minLength: 1 }, ...(schema.properties ?? {}) },
    required: ["id", ...(schema.required ?? [])],
    additionalProperties: false,
  };
}

function withoutId(schema: JsonSchema, input: ToolInput): ToolInput {
  const { id: _id, ...rest } = input;
  return rest;
}

const idOf = (input: ToolInput): string => String(input.id ?? "");

class HumanActionError extends Error {}

/** 人間の作業でないものを「あなた待ち」に出さないため、waiting_on: human には human_action を求める */
function assertHumanAction(input: ToolInput): void {
  const errors = validateHumanAction(input.data as Record<string, unknown> | undefined);
  if (errors.length > 0) throw new HumanActionError(errors.join("; "));
}

export const HUB_TOOLS: ToolSpec[] = [
  {
    name: "qt_work_begin",
    description:
      "Conductor が自分でタスクの作業を始める。実行先「Conductor」の lease を取り、タスクは進行中になる。終わったら qt_work_end で外す",
    schema: {
      type: "object",
      properties: { task_id: { type: "string", pattern: "^tsk_[0-9a-f]{16}$" } },
      required: ["task_id"],
      additionalProperties: false,
    },
    run: async (fetch, hub, input) => {
      const task = (await hubGet(fetch, hub, `/v1/tasks/${String(input.task_id)}`)) as {
        project_id?: string | null;
      };
      if (!task.project_id) {
        throw new HubRequestError(
          400,
          "validation_failed",
          "プロジェクトの無いタスクには lease を取れない。先に project_id を付ける",
        );
      }
      // Conductor の作業はプロジェクトの既定の能力ラベル (unity など) を問わない
      return hubPost(fetch, hub, "/v1/leases", {
        project_id: task.project_id,
        task_id: input.task_id,
        executor_id: "conductor",
        requires: [],
      });
    },
  },
  {
    name: "qt_work_end",
    description:
      "qt_work_begin で始めた Conductor の作業を終える。finished: true なら済み (開いた PR があればレビュー、無ければ完了)、false なら中断になる",
    schema: {
      type: "object",
      properties: {
        lease_id: { type: "string", pattern: "^lse_[0-9a-f]{16}$" },
        finished: { type: "boolean" },
      },
      required: ["lease_id", "finished"],
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubPost(fetch, hub, `/v1/leases/${String(input.lease_id)}/release`, {
        reason: input.finished === true ? "closed" : "cancelled",
      }),
  },
  {
    name: "qt_summary",
    description: "Hub の要約 (GET /v1/summary)",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run: (fetch, hub) => hubGet(fetch, hub, "/v1/summary"),
  },
  {
    name: "qt_task_create",
    description:
      "タスクを作る (POST /v1/tasks)。状態は出来事から Hub が決めるので status は付けない (未着手で作られる)。data.waiting_on を human にするなら data.human_action に人間にしてほしいこと、data.why_human に人間にしかできない理由を1行で書く (マージ待ちだけのもの・おすすめのあるものは human にしない)",
    schema: toolInputSchemas.taskCreate,
    run: (fetch, hub, input, toolUseId) => {
      assertHumanAction(input);
      return hubPost(fetch, hub, "/v1/tasks", input, toolUseId);
    },
  },
  {
    name: "qt_task_update",
    description:
      "タスクを更新する (PATCH /v1/tasks/:id)。状態は出来事 (Worker の付け外し・PR・あなたへの頼み) から Hub が決める。status で直接変えられるのは取り消し (cancelled) と開き直し (open) だけ。Conductor が自分で作業するときは qt_work_begin / qt_work_end を使う。data.waiting_on を human にするなら data.human_action と data.why_human を書く",
    schema: withId(toolInputSchemas.taskPatch),
    run: (fetch, hub, input) => {
      assertHumanAction(input);
      return hubPatch(
        fetch,
        hub,
        `/v1/tasks/${idOf(input)}`,
        withoutId(toolInputSchemas.taskPatch, input),
      );
    },
  },
  {
    name: "qt_task_list",
    description: "タスクの一覧 (GET /v1/tasks)",
    schema: {
      type: "object",
      properties: {
        status: { type: "string" },
        project_id: { type: "string" },
        parent_id: { type: "string" },
        q: { type: "string" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/tasks", {
        status: input.status as string | undefined,
        project_id: input.project_id as string | undefined,
        parent_id: input.parent_id as string | undefined,
        q: input.q as string | undefined,
      }),
  },
  {
    name: "qt_task_get",
    description: "タスクと lease・artifact・直近のイベント (GET /v1/tasks/:id)",
    schema: withId({ type: "object", properties: {} }),
    run: (fetch, hub, input) => hubGet(fetch, hub, `/v1/tasks/${idOf(input)}`),
  },
  {
    name: "qt_candidates",
    description: "実行先の候補 (GET /v1/candidates, 6.7)",
    schema: {
      type: "object",
      properties: { project_id: { type: "string" }, requires: { type: "string" } },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/candidates", {
        project_id: input.project_id as string | undefined,
        requires: input.requires as string | undefined,
      }),
  },
  {
    name: "qt_lease_list",
    description: "lease の一覧 (GET /v1/leases)。取得と返却は qt_exec_* が行う",
    schema: {
      type: "object",
      properties: {
        status: { type: "string" },
        executor_id: { type: "string" },
        project_id: { type: "string" },
        task_id: { type: "string" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/leases", {
        status: input.status as string | undefined,
        executor_id: input.executor_id as string | undefined,
        project_id: input.project_id as string | undefined,
        task_id: input.task_id as string | undefined,
      }),
  },
  {
    name: "qt_artifact_upsert",
    description: "artifact の作成または上書き (PUT /v1/artifacts)",
    schema: toolInputSchemas.artifactPut,
    run: (fetch, hub, input) => hubPut(fetch, hub, "/v1/artifacts", input),
  },
  {
    name: "qt_artifact_list",
    description: "成果物の一覧 (GET /v1/artifacts)。kind と task_id で絞れる",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string" },
        task_id: { type: "string" },
        limit: { type: "integer" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/artifacts", {
        kind: input.kind as string | undefined,
        task_id: input.task_id as string | undefined,
        limit: input.limit !== undefined ? String(input.limit) : undefined,
      }),
  },
  {
    name: "qt_prs",
    description: "PR の一覧 (GET /v1/prs)",
    schema: {
      type: "object",
      properties: { state: { type: "string" }, needs_attention: { type: "boolean" } },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/prs", {
        state: input.state as string | undefined,
        needs_attention: input.needs_attention === true ? "1" : undefined,
      }),
  },
  {
    name: "qt_event_add",
    description: "全体イベントを足す (POST /v1/events)",
    schema: toolInputSchemas.eventCreate,
    run: (fetch, hub, input, toolUseId) => hubPost(fetch, hub, "/v1/events", input, toolUseId),
  },
  {
    name: "qt_memory_add",
    description: "記憶を足す (POST /v1/memories)",
    schema: toolInputSchemas.memoryCreate,
    run: (fetch, hub, input, toolUseId) => hubPost(fetch, hub, "/v1/memories", input, toolUseId),
  },
  {
    name: "qt_memory_search",
    description:
      "記憶を探す (GET /v1/memories)。q は空白で区切った語をすべて含むもの (3 文字以上の部分一致)",
    schema: {
      type: "object",
      properties: {
        q: { type: "string" },
        scope: { type: "string" },
        kind: { type: "string" },
        status: { type: "string" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/memories", {
        q: input.q as string | undefined,
        scope: input.scope as string | undefined,
        kind: input.kind as string | undefined,
        status: input.status as string | undefined,
      }),
  },
  {
    name: "qt_memory_supersede",
    description: "記憶を新しい内容で置き換える (POST /v1/memories/:id/supersede)",
    schema: withId(toolInputSchemas.memoryCreate),
    run: (fetch, hub, input, toolUseId) =>
      hubPost(
        fetch,
        hub,
        `/v1/memories/${idOf(input)}/supersede`,
        withoutId(toolInputSchemas.memoryCreate, input),
        toolUseId,
      ),
  },
  {
    name: "qt_memory_review_list",
    description:
      "記憶の見直しの項目を見る (GET /v1/memory-reviews)。status は open (人間の答え待ち)・answered (自由記述の指示が来て整理役の待ち)・applied・dismissed。docs/design/memory-review.md",
    schema: {
      type: "object",
      properties: { status: { type: "string" } },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/memory-reviews", { status: input.status as string | undefined }),
  },
  {
    name: "qt_memory_review_create",
    description:
      "整理役として、記憶の見直しの項目を作る (POST /v1/memory-reviews)。kind は conflict (同じ対象で逆のことを言う2件。memory_ids は古い・新しいの順。proposal はまとめ直した文)・overlap (同じことを言う記憶。proposal はまとめた文が要る)・empty (元の話が分からない自動の記録)・stale (後の決まりや今の作りで、もう当てはまらなくなった記憶。memory_ids は1件、why になぜ古くなったかの見立て)。why は、食い違いなら何が逆かを1行で。人間は Console の記憶の画面で答え、選択肢で決まる直しは Hub がその場で行う",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["conflict", "overlap", "empty", "stale"] },
        scope: { type: "string" },
        title: { type: "string" },
        why: { type: "string" },
        memory_ids: { type: "array", items: { type: "string" } },
        proposal: { type: "string" },
      },
      required: ["kind", "scope", "title", "why", "memory_ids"],
      additionalProperties: false,
    },
    run: (fetch, hub, input, toolUseId) =>
      hubPost(fetch, hub, "/v1/memory-reviews", input, toolUseId),
  },
  {
    name: "qt_memory_review_applied",
    description:
      "整理役として、自由記述の指示 (status: answered の項目) どおりに記憶を直し終えたことを記録する (POST /v1/memory-reviews/:id/applied)。対応する要対応の followup も閉じる",
    schema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    run: (fetch, hub, input, toolUseId) =>
      hubPost(fetch, hub, `/v1/memory-reviews/${idOf(input)}/applied`, {}, toolUseId),
  },
  {
    name: "qt_agenda_add",
    description:
      "agenda を足す (POST /v1/agenda)。image_paths に手元の画像の絶対パス (png/jpg/webp) を渡すと判断のカードに画像が付く",
    schema: toolInputSchemas.agendaCreate,
    run: async (fetch, hub, input, toolUseId, processRun) => {
      const { image_paths: _paths, ...rest } = input;
      const { attachments, warnings } = await attachmentsFromToolInput(input, processRun);
      const body = attachments.length > 0 ? { ...rest, attachments } : rest;
      const out = (await hubPost(fetch, hub, "/v1/agenda", body, toolUseId)) as Record<
        string,
        unknown
      >;
      return warnings.length > 0 ? { ...out, image_warnings: warnings } : out;
    },
  },
  {
    name: "qt_console_reply",
    description:
      "Console の会話に返事を足す (POST /v1/console/replies)。image_paths に手元の画像の絶対パス (png/jpg/webp) を渡すと返事に画像が付く",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1 },
        in_reply_to: { type: "string" },
        turn_id: { type: "string" },
        image_paths: { type: "array", items: { type: "string", minLength: 1 } },
        attachments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              mime: { type: "string", minLength: 1 },
              data_base64: { type: "string", minLength: 1 },
            },
            required: ["mime", "data_base64"],
          },
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    run: async (fetch, hub, input, toolUseId, processRun) => {
      const { image_paths: _paths, ...rest } = input;
      // 本文の [qt-image: パス] の印も、ターン終わりの返事と同じく画像にする
      const extracted = extractImageMarkers(typeof rest.text === "string" ? rest.text : "");
      const paths = [
        ...(Array.isArray(input.image_paths) ? (input.image_paths as unknown[]) : []),
        ...extracted.paths,
      ].filter((p): p is string => typeof p === "string");
      const { attachments, warnings } = await attachmentsFromToolInput(
        { ...input, image_paths: paths },
        processRun,
      );
      const body = {
        ...rest,
        ...(extracted.paths.length > 0 && extracted.text ? { text: extracted.text } : {}),
        finalized: true,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      const out = (await hubPost(fetch, hub, "/v1/console/replies", body, toolUseId)) as Record<
        string,
        unknown
      >;
      return warnings.length > 0 ? { ...out, image_warnings: warnings } : out;
    },
  },
  {
    name: "qt_agenda_update",
    description: "agenda の状態を変える (PATCH /v1/agenda/:id)",
    schema: withId({
      type: "object",
      properties: { status: { type: "string", enum: ["open", "done", "dropped"] } },
      required: ["status"],
    }),
    run: (fetch, hub, input) =>
      hubPatch(
        fetch,
        hub,
        `/v1/agenda/${idOf(input)}`,
        withoutId({ type: "object", properties: {} }, input),
      ),
  },
  {
    name: "qt_agenda_list",
    description: "agenda の一覧 (GET /v1/agenda)",
    schema: {
      type: "object",
      properties: { status: { type: "string" } },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/agenda", { status: input.status as string | undefined }),
  },
  {
    name: "qt_journal_put",
    description: "その日のまとめを書く (PUT /v1/journal/:date)",
    schema: {
      type: "object",
      properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        summary: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
      },
      required: ["date", "summary"],
      additionalProperties: false,
    },
    run: (fetch, hub, input) => {
      const { date, ...body } = input;
      return hubPut(fetch, hub, `/v1/journal/${String(date)}`, body);
    },
  },
  {
    name: "qt_project_put",
    description: "プロジェクトを登録する (PUT /v1/projects/:id)",
    schema: withId(toolInputSchemas.projectPut),
    run: (fetch, hub, input) =>
      hubPut(
        fetch,
        hub,
        `/v1/projects/${idOf(input)}`,
        withoutId(toolInputSchemas.projectPut, input),
      ),
  },
  {
    name: "qt_pool_put",
    description: "pool を登録する (PUT /v1/pools/:id)。L-05 の停止にも使う",
    schema: withId(toolInputSchemas.poolPut),
    run: (fetch, hub, input) =>
      hubPut(fetch, hub, `/v1/pools/${idOf(input)}`, withoutId(toolInputSchemas.poolPut, input)),
  },
  {
    name: "qt_executor_put",
    description: "実行先を登録する (PUT /v1/executors/:id)",
    schema: withId(toolInputSchemas.executorPut),
    run: (fetch, hub, input) =>
      hubPut(
        fetch,
        hub,
        `/v1/executors/${idOf(input)}`,
        withoutId(toolInputSchemas.executorPut, input),
      ),
  },
];

/** TL-01: Hub が応答しないときは結果をエラーにし、理由を返す。黙って成功扱いにしない */
export function toToolResult(err: unknown): { error: { code: string; message: string } } {
  if (err instanceof HubRequestError) {
    return { error: { code: err.code, message: err.message } };
  }
  return { error: { code: "internal", message: String(err) } };
}

/** 登録用の定義一覧 (register.ts が $.tool.register へ渡す) */
export function hubToolSpecs(): { name: string; description: string; inputSchema: JsonSchema }[] {
  return HUB_TOOLS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.schema,
  }));
}

export function isHubToolName(name: string): boolean {
  return HUB_TOOLS.some((spec) => spec.name === name);
}

/** tool.call で届いた Hub ツールの呼び出しを実行する。結果か TL-01 のエラー形を返す */
export async function runHubTool(
  fetch: HubFetch,
  hubUrl: string,
  name: string,
  input: ToolInput,
  toolUseId?: string,
  processRun?: ProcessRun,
): Promise<unknown> {
  const spec = HUB_TOOLS.find((s) => s.name === name);
  if (!spec) return { error: { code: "not_found", message: `未知のツールです: ${name}` } };
  const errors = validateJsonSchema(spec.schema, input);
  if (errors.length > 0) {
    return { error: { code: "validation_failed", message: errors.join("; ") } };
  }
  try {
    // TL-02: POST には毎回 Idempotency-Key を付ける (tool_use の ID から作る)
    return await spec.run(fetch, hubUrl, input, toolUseId, processRun);
  } catch (err) {
    if (err instanceof HumanActionError) {
      return { error: { code: "validation_failed", message: err.message } };
    }
    return toToolResult(err);
  }
}
