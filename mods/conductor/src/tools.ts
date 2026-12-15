import { sessionPaths } from "@quartetto/core/pure/conductor-inbox";
// Hub ツールの定義と実行 (7.4)。登録と呼び出しの受け付けは register.ts が行い、
// ここは定義表と、名前を受けて Hub を叩く実行だけを持つ。
// 入力スキーマは @quartetto/core の pure/json-schemas.ts と同じにし、応答は Hub の JSON をそのまま返す。
import { validateHumanAction } from "@quartetto/core/pure/console";
import { isHumanDoneArtifact } from "@quartetto/core/pure/deliverable";
import {
  type JsonSchema,
  toolInputSchemas,
  validateJsonSchema,
} from "@quartetto/core/pure/json-schemas";
import { MEMORY_RULE_CONTENT_MAX } from "@quartetto/core/pure/memory-review";
import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import { acceptanceRefusal } from "./acceptance.js";
import type { HubFetch, ProcessRun } from "./caps.js";
import { attachmentsFromToolInput, extractImageMarkers } from "./console-images.js";
import { artifactDataWithDeploy } from "./deploy-gate.js";
import { findForbiddenHumanWord, forbiddenHumanWordRefusal } from "./forbidden-words.js";
import { guardStats } from "./guard-stats.js";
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
    sessionRoot?: () => string | null,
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Hub の PATCH は data を丸ごと置き換えるので、渡したキーだけを今の data に重ねる。null はそのキーを消す */
export function mergeTaskData(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current, ...patch };
  for (const [key, value] of Object.entries(patch)) if (value === null) delete merged[key];
  return merged;
}

/** 閉じた lease は増え続けて一覧が毎回数万文字になるため、status もタスクも名指ししないときは動いているものだけを返す */
export function leaseListStatus(input: ToolInput): string | undefined {
  if (input.status === "all") return undefined;
  if (typeof input.status === "string" && input.status) return input.status;
  return input.task_id ? undefined : "active";
}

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
      "Conductor が自分でタスクの作業を始める。エージェント「Conductor」の lease を取り、タスクは進行中になる。終わったら qt_work_end で外す",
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
        agent_id: "conductor",
        requires: [],
      });
    },
  },
  {
    name: "qt_work_end",
    description:
      'qt_work_begin で始めた Conductor の作業を終える。finished: true なら済み (開いた PR があればレビュー、無ければ完了)、false なら中断になる。完了には成果物の URL が要る。タスクに http(s) の成果物が無ければ断るので、deliverables に {kind, ref} を渡して登録するか、先に qt_artifact_upsert で登録する。人の手の作業は、deliverables に {kind: "human_done", ref: 人間の発言 con_… か、そのタスクの出来事 evt_…} を渡して閉じる',
    schema: {
      type: "object",
      properties: {
        lease_id: { type: "string", pattern: "^lse_[0-9a-f]{16}$" },
        finished: { type: "boolean" },
        deliverables: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", minLength: 1 },
              ref: { type: "string", minLength: 1 },
            },
            required: ["kind", "ref"],
            additionalProperties: false,
          },
        },
      },
      required: ["lease_id", "finished"],
      additionalProperties: false,
    },
    run: async (fetch, hub, input, _toolUseId, processRun, sessionRoot) => {
      if (input.finished === true) {
        const lease = (await hubGet(fetch, hub, `/v1/leases/${String(input.lease_id)}`)) as {
          task_id?: string | null;
        };
        const taskId = lease.task_id ?? null;
        const passed = (Array.isArray(input.deliverables) ? input.deliverables : []) as {
          kind: string;
          ref: string;
        }[];
        for (const d of passed) {
          const data = processRun
            ? await artifactDataWithDeploy(
                processRun,
                sessionRoot?.() ?? null,
                d.kind,
                d.ref,
                undefined,
                { fetch, url: hub },
              )
            : undefined;
          await hubPut(fetch, hub, "/v1/artifacts", {
            kind: d.kind,
            ref: d.ref,
            task_id: taskId,
            lease_id: input.lease_id,
            ...(data ? { data } : {}),
          });
        }
        const task = taskId
          ? ((await hubGet(fetch, hub, `/v1/tasks/${taskId}`)) as {
              artifacts?: { kind?: string; ref?: string }[];
            })
          : null;
        const artifacts = [...(task?.artifacts ?? []), ...passed];
        const notAccepted = taskId ? await acceptanceRefusal(fetch, hub, taskId) : null;
        if (notAccepted) throw new HubRequestError(409, "needs_acceptance", notAccepted);
        // 人の手の作業は human_done (Hub が記録を確かめて登録したもの) でも完了にできる
        const hasDeliverable = artifacts.some(
          (a) =>
            (typeof a.ref === "string" && /^https?:\/\//.test(a.ref)) || isHumanDoneArtifact(a),
        );
        if (!hasDeliverable) {
          throw new HubRequestError(
            400,
            "validation_failed",
            '完了には成果物の URL が必要です。タスクに http(s) の成果物がありません。qt_work_end の deliverables に {kind, ref} を渡して登録するか、先に qt_artifact_upsert で成果物の URL を登録してから呼び直してください。人の手の作業は {kind: "human_done", ref: 人間の発言 con_… か、そのタスクの出来事 evt_…} で閉じます',
          );
        }
      }
      return hubPost(fetch, hub, `/v1/leases/${String(input.lease_id)}/release`, {
        reason: input.finished === true ? "closed" : "cancelled",
      });
    },
  },
  {
    name: "qt_summary",
    description:
      "Hub の要約。guard_stats: true で今のセッションのルール別の拒否、再拒否と再許可の件数を含める",
    schema: {
      type: "object",
      properties: { guard_stats: { type: "boolean" } },
      additionalProperties: false,
    },
    run: async (fetch, hub, input) => {
      const summary = (await hubGet(fetch, hub, "/v1/summary")) as Record<string, unknown>;
      return input.guard_stats ? { ...summary, guard_stats: guardStats.snapshot() } : summary;
    },
  },
  {
    name: "qt_task_create",
    description:
      "タスクを作る (POST /v1/tasks)。状態は出来事から Hub が決めるので status は付けない (未着手で作られる)。data.waiting_on を human にするなら data.human_action に人間にしてほしいこと、data.why_human に人間にしかできない理由を1行で書く (マージ待ちだけのもの・おすすめのあるものは human にしない)。ブラウザか SSH だけでできる作業は data.human_where に browser を書く。マシンの前の作業は日本時間19〜24時にしか出せない。人間が着手を止めたものは data.waiting_on に hold、条件を待つものは condition と data.condition に条件を書く (condition は6時間ごとに見直しの起こしが来る。条件が別のタスクの済みなら data.after_task にその id を書くと、済むまで起こさず、済んだらすぐ起こす)。Muse のスレッドから引き継ぐ作業は data.from_muse_thread にスレッドの URL を書く (Worker を始めるときに、スレッドの人間の発言が原文で指示書に載る)",
    schema: toolInputSchemas.taskCreate,
    run: (fetch, hub, input, toolUseId) => {
      assertHumanAction(input);
      return hubPost(fetch, hub, "/v1/tasks", input, toolUseId);
    },
  },
  {
    name: "qt_task_update",
    description:
      "タスクを更新する (PATCH /v1/tasks/:id)。data は渡したキーだけを今の data に重ね、null のキーは消す。状態は出来事 (Worker の付け外し・PR・あなたへの頼み) から Hub が決める。status で直接変えられるのは取り消し (cancelled) と開き直し (open) だけ。開いた PR のあるタスクを取り消すときは pr_action ({action: close か keep, reason}) が要り、close なら gh pr close でその PR も閉じる。Conductor が自分で作業するときは qt_work_begin / qt_work_end を使う。data.waiting_on を human にするなら data.human_action と data.why_human を書き、ブラウザか SSH だけでできるなら data.human_where に browser を書く (マシンの前の作業は日本時間19〜24時にしか出せない)。人間が着手を止めたものは data.waiting_on に hold、条件を待つものは condition と data.condition に条件を書く (condition は6時間ごとに見直しの起こしが来る。条件が別のタスクの済みなら data.after_task にその id を書くと、済むまで起こさず、済んだらすぐ起こす)",
    schema: withId(toolInputSchemas.taskPatch),
    run: async (fetch, hub, input) => {
      assertHumanAction(input);
      const body = withoutId(toolInputSchemas.taskPatch, input);
      if (isRecord(body.data)) {
        const task = (await hubGet(fetch, hub, `/v1/tasks/${idOf(input)}`)) as { data?: unknown };
        body.data = mergeTaskData(isRecord(task.data) ? task.data : {}, body.data);
      }
      return hubPatch(fetch, hub, `/v1/tasks/${idOf(input)}`, body);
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
    description:
      "エージェント×台（Claude API は提供先ごと）の候補 (GET /v1/candidates, 6.7)。is_primary はプライマリ、recommended_agent_id は共有枠を除く自動割り当て先、wait_for は空きを待つ担当。並列実行時は parallel: true。available と capabilities を確認し、operations で途中送信 (send: midway / after_turn)、再利用 (reuse)、中断 (interrupt)、承認 (approval)、Artifact 公開 (publish)、モデルの選び方 (model_source) を比較する",
    schema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        requires: { type: "string" },
        parallel: { type: "boolean" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/candidates", {
        runner: "true",
        exclude_pool_id: CLAUDE_USAGE_POOL_ID,
        parallel: input.parallel === true ? "true" : undefined,
        project_id: input.project_id as string | undefined,
        requires: input.requires as string | undefined,
      }),
  },
  {
    name: "qt_lease_list",
    description:
      "lease の一覧 (GET /v1/leases)。取得と返却は qt_exec_* が行う。status も task_id も渡さないときは動いている (active) lease だけを返す。閉じたものも要るときは status に all を渡す",
    schema: {
      type: "object",
      properties: {
        status: { type: "string" },
        agent_id: { type: "string" },
        provider_id: { type: "string" },
        host_id: { type: "string" },
        project_id: { type: "string" },
        task_id: { type: "string" },
      },
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubGet(fetch, hub, "/v1/leases", {
        status: leaseListStatus(input),
        agent_id: input.agent_id as string | undefined,
        provider_id: input.provider_id as string | undefined,
        host_id: input.host_id as string | undefined,
        project_id: input.project_id as string | undefined,
        task_id: input.task_id as string | undefined,
      }),
  },
  {
    name: "qt_artifact_upsert",
    description:
      'artifact の作成または上書き (PUT /v1/artifacts)。人の手の作業は {kind: "human_done", ref: 人間の発言 con_… か、そのタスクの出来事 evt_…, task_id} で閉じる。quartetto のコミットの URL は、デプロイの面の判定を付けて登録する',
    schema: toolInputSchemas.artifactPut,
    run: async (fetch, hub, input, _toolUseId, processRun, sessionRoot) => {
      const data = processRun
        ? await artifactDataWithDeploy(
            processRun,
            sessionRoot?.() ?? null,
            String(input.kind ?? ""),
            String(input.ref ?? ""),
            isRecord(input.data) ? input.data : undefined,
            { fetch, url: hub },
          )
        : undefined;
      return hubPut(fetch, hub, "/v1/artifacts", data ? { ...input, data } : input);
    },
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
    description:
      "全体イベントを足す (POST /v1/events)。判断のカードは作れないので、type に question_to_human は渡さず、qt_agenda_add の kind question_to_human を使う。人の手の作業を確かめた結果を task_id 付きで残せば、返る id (evt_…) を human_done の ref にしてそのタスクを閉じられる",
    schema: toolInputSchemas.eventCreate,
    run: (fetch, hub, input, toolUseId) => {
      // type question_to_human はイベントとして記録されるだけで判断のカードにならないので断る
      if (input.type === "question_to_human") {
        throw new HubRequestError(
          400,
          "validation_failed",
          "qt_event_add の type question_to_human では判断のカードは作られません。判断は qt_agenda_add の kind question_to_human で出してください",
        );
      }
      return hubPost(fetch, hub, "/v1/events", input, toolUseId);
    },
  },
  {
    name: "qt_memory_add",
    description: `記憶を足す (POST /v1/memories)。人間の訂正・好み・判断の理由や、次に同じ場面で振る舞いを変える落とし穴は、気づいたその場で書き足す。書かないもの: CLAUDE.md にある決まり、ガード・フック・Hub が止める決まり (仕組みにしたら記憶は要らない)、コードや docs を読めば分かる実装の事実、一回きりの出来事や作業の進み (タスクと journal に置く)。ゲームやプロジェクトに頼らない決まりは scope を global にする。lesson・decision・preference の content は、何をする・しないを${MEMORY_RULE_CONTENT_MAX}字までの1行で書き、経緯・日付・発言は書かない (発言は quote へ)。fact は1事実1行`,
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
    name: "qt_dreaming_run",
    description:
      "dreaming (記憶の洗い出し) をその場で1回回す (POST /v1/dreaming/run)。その日の分が済んでいても回し、次の見回りで記憶の整理役が起きる。作った提案の ref と件数を返す",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run: async (fetch, hub, _input, toolUseId) => {
      const out = (await hubPost(fetch, hub, "/v1/dreaming/run", {}, toolUseId)) as {
        ref?: string;
        proposals?: number;
        merged?: number;
        already?: boolean;
      };
      return {
        ref: out.ref,
        proposals: out.proposals,
        merged: out.merged,
        already: out.already,
      };
    },
  },
  {
    name: "qt_memory_supersede",
    description:
      "記憶を新しい内容で置き換える (POST /v1/memories/:id/supersede)。content の書き方は qt_memory_add と同じ",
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
      "Console の会話に返事を足す (POST /v1/console/replies)。ターンの文は自動で Console に出るので、ここには人間の発言への先の一言かターン途中の急ぎだけを書き、同じことをターンの文で繰り返さない。ホスト名は Hub に登録されたホスト ID で指定してください。image_paths に手元の画像の絶対パス (png/jpg/webp) を渡すと返事に画像が付く。in_reply_to の発言が作業の症状・不具合・直してほしい点なら、symptom_task_id にそのタスクの id (場面は symptom_scene) を渡すと、発言の原文がそのタスクの症状に写り、受け取りで1件ずつ見ることになる",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1 },
        in_reply_to: { type: "string" },
        symptom_task_id: { type: "string", pattern: "^tsk_[0-9a-f]{16}$" },
        symptom_scene: { type: "string", minLength: 1 },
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
      const forbidden = typeof input.text === "string" ? findForbiddenHumanWord(input.text) : null;
      if (forbidden) {
        throw new HubRequestError(400, "validation_failed", forbiddenHumanWordRefusal(forbidden));
      }
      const {
        image_paths: _paths,
        symptom_task_id: symptomTaskId,
        symptom_scene: symptomScene,
        ...rest
      } = input;
      if (symptomTaskId !== undefined && typeof input.in_reply_to !== "string") {
        throw new HubRequestError(
          400,
          "validation_failed",
          "symptom_task_id は in_reply_to (症状を言った発言の id) と一緒に渡す",
        );
      }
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
      // 返事より先に症状を写す。発言やタスクが違えばここで断り、返事を二重に出さない
      const symptom =
        typeof symptomTaskId === "string"
          ? await hubPost(fetch, hub, `/v1/tasks/${symptomTaskId}/symptoms`, {
              message_id: input.in_reply_to,
              ...(typeof symptomScene === "string" ? { scene: symptomScene } : {}),
            })
          : undefined;
      const out = (await hubPost(fetch, hub, sessionPaths.output, body, toolUseId)) as Record<
        string,
        unknown
      >;
      const withSymptom = symptom === undefined ? out : { ...out, symptom };
      return warnings.length > 0 ? { ...withSymptom, image_warnings: warnings } : withSymptom;
    },
  },
  {
    name: "qt_task_symptom_add",
    description:
      "人間の言った症状をタスクに写す (POST /v1/tasks/:id/symptoms)。Console の発言は message_id (con_…) を渡すと Hub が原文をそのまま写す。Console 以外 (Muse のスレッドの人間の発言など) は words に原文、source に出どころの URL を渡す。scene に場面 (Conductor の読み) を書く。写した症状は、Worker の済みの報告を受け取るときに1件ずつ見る",
    schema: {
      type: "object",
      properties: {
        task_id: { type: "string", pattern: "^tsk_[0-9a-f]{16}$" },
        message_id: { type: "string", pattern: "^con_[0-9a-f]{16}$" },
        words: { type: "string", minLength: 1 },
        source: { type: "string", minLength: 1 },
        scene: { type: "string", minLength: 1 },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    run: (fetch, hub, input) => {
      const { task_id: taskId, ...body } = input;
      return hubPost(fetch, hub, `/v1/tasks/${String(taskId)}/symptoms`, body);
    },
  },
  {
    name: "qt_task_symptom_drop",
    description:
      "タスクの症状を外す (POST /v1/tasks/:id/symptoms/:sid/drop)。人間が取り下げたときと写し違いだけに使い、reason に理由を書く。直ったものは外さず、受け取りで直ったと記録する",
    schema: {
      type: "object",
      properties: {
        task_id: { type: "string", pattern: "^tsk_[0-9a-f]{16}$" },
        symptom_id: { type: "string", pattern: "^sym_[0-9a-f]{16}$" },
        reason: { type: "string", minLength: 1 },
      },
      required: ["task_id", "symptom_id", "reason"],
      additionalProperties: false,
    },
    run: (fetch, hub, input) =>
      hubPost(
        fetch,
        hub,
        `/v1/tasks/${String(input.task_id)}/symptoms/${String(input.symptom_id)}/drop`,
        { reason: input.reason },
      ),
  },
  {
    name: "qt_agenda_update",
    description:
      "agenda の状態を変える (PATCH /v1/agenda/:id)。人間の訂正 (rule_candidate) は記憶に書くだけでは閉じない。done には fix に仕組みの直しのコミットの URL か直すタスクの id、仕組みにしないときは dropped と reason に理由が要る。Console の人間の発言から作った followup の done には、fix にその発言より後の、答えを書いた返事の id (cor_…) が要る (その発言への先の一言は数えない)",
    schema: withId({
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "done", "dropped"] },
        fix: { type: "string" },
        reason: { type: "string" },
      },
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
    description:
      "その日のまとめを書く (PUT /v1/journal/:date)。その日の journal が既にあれば base_updated_at (読んだときの updated_at) が要り、無いか食い違えば 409 (stale_base) で今の summary・refs・updated_at が返るので、それに合わせて書き直す",
    schema: {
      type: "object",
      properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        summary: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        base_updated_at: { type: "string" },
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
    description:
      "プロジェクトを登録する (PUT /v1/projects/:id)。branch_policy は git log で運用を見て決め、PR もマージも無く main へ直接コミットしているリポジトリは direct にする",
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
    name: "qt_agent_put",
    description:
      "エージェントを登録する (PUT /v1/agents/:id)。行をまるごと置き換える。エージェントを1つ足すのはこの1行だけで、組める台は needs と台の labels の計算で決まる (Codex なら kind: codex・needs: [tool:codex]・abilities: [coding]・config: {cli_path, model})",
    schema: withId(toolInputSchemas.agentPut),
    run: (fetch, hub, input) =>
      hubPut(fetch, hub, `/v1/agents/${idOf(input)}`, withoutId(toolInputSchemas.agentPut, input)),
  },
  {
    name: "qt_host_put",
    description:
      "台を登録する (PUT /v1/hosts/:id)。行をまるごと置き換える。labels は台の報告が書くので渡さない",
    schema: withId(toolInputSchemas.hostPut),
    run: (fetch, hub, input) =>
      hubPut(fetch, hub, `/v1/hosts/${idOf(input)}`, withoutId(toolInputSchemas.hostPut, input)),
  },
  {
    name: "qt_provider_put",
    description:
      "API 提供先を登録する (PUT /v1/providers/:id)。Claude API エージェントの下に1行足すだけ。鍵は台の ~/.config/quartetto/keys/<api_key_file> に置く (値は渡さない)。base_url がある行は model 必須",
    schema: withId(toolInputSchemas.providerPut),
    run: (fetch, hub, input) =>
      hubPut(
        fetch,
        hub,
        `/v1/providers/${idOf(input)}`,
        withoutId(toolInputSchemas.providerPut, input),
      ),
  },
];

/** TL-01: Hub が応答しないときは結果をエラーにし、理由を返す。黙って成功扱いにしない */
export function toToolResult(err: unknown): {
  error: { code: string; message: string; details?: Record<string, unknown> };
} {
  if (err instanceof HubRequestError) {
    return {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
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
  sessionRoot?: () => string | null,
): Promise<unknown> {
  const spec = HUB_TOOLS.find((s) => s.name === name);
  if (!spec) return { error: { code: "not_found", message: `未知のツールです: ${name}` } };
  const errors = validateJsonSchema(spec.schema, input);
  if (errors.length > 0) {
    return { error: { code: "validation_failed", message: errors.join("; ") } };
  }
  try {
    // TL-02: POST には毎回 Idempotency-Key を付ける (tool_use の ID から作る)
    return await spec.run(fetch, hubUrl, input, toolUseId, processRun, sessionRoot);
  } catch (err) {
    if (err instanceof HumanActionError) {
      return { error: { code: "validation_failed", message: err.message } };
    }
    return toToolResult(err);
  }
}
