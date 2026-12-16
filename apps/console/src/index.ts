import type { ArtifactGroup } from "@quartetto/core/pure/artifact-view";
import type {
  ConsoleAgendaChange,
  ConsoleAgendaListStatus,
  ConsoleApiShape,
  ConsoleMemoryCreate,
  ConsoleMemoryReviewAnswer,
  ConsoleMessageCreate,
} from "@quartetto/core/pure/console";
// Console の Worker (CN-01)。quartetto-console として Hub とは別に置く。
// 入口で Access の JWT を検証し (CN-02)、Hub へはサービスバインディングの RPC だけを使う (CN-03)。
// Console は HUB_TOKEN を持たない。
import type { RunnerChange, WorkspaceChange } from "@quartetto/core/pure/runner-setup";
import type { InstructionInput } from "@quartetto/core/pure/worker-instruction";
import { type AccessConfig, AccessError, verifyAccessJwt } from "./access.js";

export interface ConsoleEnv {
  /** サービスバインディング (Hub の ConsoleApi への RPC) */
  HUB: ConsoleApiShape;
  /** static assets */
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** テスト・ローカル用: JWKS の JSON を直接入れる場合だけ使う。通常は certs から取る */
  ACCESS_JWKS_JSON?: string;
}

export interface ConsoleDeps {
  verify?: (token: string | null, config: AccessConfig) => Promise<Record<string, unknown>>;
  fetchFn?: typeof fetch;
}

function consoleJson(request: Request, url: URL) {
  const origin = request.headers.get("Origin");
  const type = request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  return (!origin || origin === url.origin) && type === "application/json";
}

function forbidden(message: string): Response {
  return Response.json({ error: { code: "forbidden", message } }, { status: 403 });
}

export async function handleConsoleRequest(
  request: Request,
  env: ConsoleEnv,
  deps: ConsoleDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("not found", { status: 404 });
  }
  // CN-02: API は Access の JWT が合わなければ 403
  const verify = deps.verify ?? verifyAccessJwt;
  const config: AccessConfig = {
    teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
    aud: env.ACCESS_AUD ?? "",
    jwks: env.ACCESS_JWKS_JSON ? JSON.parse(env.ACCESS_JWKS_JSON) : undefined,
    fetchFn: deps.fetchFn,
  };
  try {
    await verify(request.headers.get("Cf-Access-Jwt-Assertion"), config);
  } catch (err) {
    return forbidden(err instanceof AccessError ? err.message : "Access の検証に失敗しました");
  }
  try {
    if (request.method === "GET" && url.pathname === "/api/snapshot") {
      return Response.json(await env.HUB.snapshot());
    }
    if (url.pathname === "/api/runners" && request.method === "GET") {
      return Response.json(await env.HUB.runnerDevices(), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (request.method === "POST" && url.pathname.startsWith("/api/runners/")) {
      if (!consoleJson(request, url)) return forbidden("Console から操作してください");
      const body = await request.json();
      const headers = { "Cache-Control": "no-store" };
      if (url.pathname === "/api/runners/invite") {
        const host = (body as { host?: unknown } | null)?.host;
        if (typeof host !== "string") throw new Error("端末名を入力してください");
        return Response.json(await env.HUB.inviteRunner(host), { headers, status: 201 });
      }
      if (url.pathname === "/api/runners/change")
        return Response.json(await env.HUB.changeRunner(body as RunnerChange), { headers });
      if (url.pathname === "/api/runners/workspace")
        return Response.json(await env.HUB.changeWorkspace(body as WorkspaceChange), { headers });
    }
    if (request.method === "GET" && url.pathname === "/api/connections") {
      return Response.json(await env.HUB.connectionKeys(), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    // CN-23: タスクの詳細は task(id) の RPC で引く
    const taskMatch = /^\/api\/tasks\/(.+)$/.exec(url.pathname);
    if (request.method === "GET" && taskMatch) {
      return Response.json(await env.HUB.task(decodeURIComponent(taskMatch[1] ?? "")));
    }
    // エージェントと台の詳細は agent(id) / host(id) の RPC で引く
    const agentMatch = /^\/api\/agents\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && agentMatch) {
      return Response.json(await env.HUB.agent(decodeURIComponent(agentMatch[1] ?? "")));
    }
    const hostMatch = /^\/api\/hosts\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && hostMatch) {
      return Response.json(await env.HUB.host(decodeURIComponent(hostMatch[1] ?? "")));
    }
    // CN-26: 添付の画像をバイナリで返す (会話のサムネイルと拡大表示)
    const attachmentMatch = /^\/api\/attachments\/(.+)$/.exec(url.pathname);
    if (request.method === "GET" && attachmentMatch) {
      const found = await env.HUB.attachment(decodeURIComponent(attachmentMatch[1] ?? ""));
      if (!found) {
        return Response.json({ error: { message: "添付がありません" } }, { status: 404 });
      }
      const bin = atob(found.data_base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, {
        headers: { "Content-Type": found.mime, "Cache-Control": "private, max-age=3600" },
      });
    }
    // Worker の録画: ブラウザの再生画面が Range で少しずつ読むので、そのまま Hub へ渡す
    const mediaMatch = /^\/api\/media\/(med_[0-9a-f]{16})$/.exec(url.pathname);
    if (request.method === "GET" && mediaMatch) {
      const read = await env.HUB.media(mediaMatch[1] as string, request.headers.get("Range"));
      return new Response(read.body ? new Uint8Array(read.body) : null, {
        status: read.status,
        headers: read.headers,
      });
    }
    // 終わったタスク: プロジェクト画面が開いたときにだけ引く (snapshot には入れない)。
    // /api/projects/none/finished-tasks はプロジェクト無し (project_id が NULL)
    const finishedMatch = /^\/api\/projects\/(.+)\/finished-tasks$/.exec(url.pathname);
    if (request.method === "GET" && finishedMatch) {
      const rawId = decodeURIComponent(finishedMatch[1] ?? "");
      const projectId = rawId === "none" ? null : rawId;
      const limitParam = Number(url.searchParams.get("limit") ?? "");
      const offsetParam = Number(url.searchParams.get("offset") ?? "");
      return Response.json(
        await env.HUB.finishedTasks(
          projectId,
          // limit=0 は件数だけの先読みなので、そのまま Hub へ渡す
          url.searchParams.has("limit") && Number.isFinite(limitParam) && limitParam >= 0
            ? limitParam
            : undefined,
          Number.isFinite(offsetParam) && offsetParam > 0 ? offsetParam : undefined,
        ),
      );
    }
    // 会話を遡る: 画面の一番古い発言より前のページを引く (値の検証は Hub が行う)
    if (request.method === "GET" && url.pathname === "/api/conversation/before") {
      return Response.json(
        await env.HUB.conversationBefore(
          {
            created_at: url.searchParams.get("created_at") ?? "",
            id: url.searchParams.get("id") ?? "",
          },
          Number(url.searchParams.get("limit") ?? ""),
        ),
      );
    }
    // 成果物の画面: 開いたときとタブ・絞り込み・「もっと見る」のときだけ引く (値の検証は Hub が行う)
    if (request.method === "GET" && url.pathname === "/api/artifacts") {
      const createdAt = url.searchParams.get("created_at");
      const id = url.searchParams.get("id");
      return Response.json(
        await env.HUB.artifacts({
          group: (url.searchParams.get("group") ?? "report") as ArtifactGroup,
          project_id: url.searchParams.get("project") || null,
          cursor: createdAt && id ? { created_at: createdAt, id } : null,
        }),
      );
    }
    // 控えの画面: 開いたときとタブ・「もっと見る」のときだけ引く (値の検証は Hub が行う)
    if (request.method === "POST" && url.pathname === "/api/agenda") {
      return Response.json(await env.HUB.changeAgenda(await request.json<ConsoleAgendaChange>()));
    }
    if (request.method === "GET" && url.pathname === "/api/agenda") {
      return Response.json(
        await env.HUB.agendaList({
          status: (url.searchParams.get("status") ?? "open") as ConsoleAgendaListStatus,
          cursor: url.searchParams.get("cursor"),
        }),
      );
    }
    // 検索のパレット: タスクは Hub の searchTasks (GET /v1/tasks?q= 相当) で探す
    if (request.method === "GET" && url.pathname === "/api/search") {
      return Response.json(await env.HUB.searchTasks(url.searchParams.get("q") ?? ""));
    }
    if (request.method === "POST" && url.pathname === "/api/worker-instructions") {
      if (!consoleJson(request, url)) return forbidden("Console から追加指示を送信してください");
      const input = await request.json<InstructionInput>();
      return Response.json(await env.HUB.submitWorkerInstruction(input), { status: 201 });
    }
    if (request.method === "POST" && url.pathname === "/api/messages") {
      const input = (await request.json()) as ConsoleMessageCreate;
      return Response.json(await env.HUB.postMessage(input), { status: 201 });
    }
    // FIX-66: プロジェクトの並びの保存
    if (request.method === "POST" && url.pathname === "/api/projects/reorder") {
      const input = (await request.json()) as { ids?: unknown };
      const ids = Array.isArray(input.ids)
        ? input.ids.filter((x): x is string => typeof x === "string")
        : [];
      return Response.json(await env.HUB.reorderProjects(ids));
    }
    // エージェントと台の優先の順の保存 (詳細の「…」)
    if (request.method === "POST" && url.pathname === "/api/agents/reorder") {
      const input = (await request.json()) as { ids?: unknown };
      const ids = Array.isArray(input.ids)
        ? input.ids.filter((x): x is string => typeof x === "string")
        : [];
      return Response.json(await env.HUB.reorderAgents(ids));
    }
    if (request.method === "POST" && url.pathname === "/api/providers/reorder") {
      const input = (await request.json()) as { ids?: unknown };
      const ids = Array.isArray(input.ids)
        ? input.ids.filter((x): x is string => typeof x === "string")
        : [];
      return Response.json(await env.HUB.reorderProviders(ids));
    }
    if (request.method === "POST" && url.pathname === "/api/hosts/reorder") {
      const input = (await request.json()) as { ids?: unknown };
      const ids = Array.isArray(input.ids)
        ? input.ids.filter((x): x is string => typeof x === "string")
        : [];
      return Response.json(await env.HUB.reorderHosts(ids));
    }
    // エージェントと台の使う／使わない・同時に動かせる数の変更 (リソース画面の「…」)
    const agentSettingsMatch = /^\/api\/agents\/([^/]+)\/settings$/.exec(url.pathname);
    if (request.method === "POST" && agentSettingsMatch) {
      const input = (await request.json()) as {
        is_primary?: unknown;
        enabled?: unknown;
        max_concurrency?: unknown;
      };
      return Response.json(
        await env.HUB.updateAgentSettings(decodeURIComponent(agentSettingsMatch[1] as string), {
          ...(input.is_primary !== undefined ? { is_primary: input.is_primary } : {}),
          enabled: input.enabled,
          max_concurrency: input.max_concurrency,
        }),
      );
    }
    const providerSettingsMatch = /^\/api\/providers\/([^/]+)\/settings$/.exec(url.pathname);
    if (request.method === "POST" && providerSettingsMatch) {
      const input = (await request.json()) as { enabled?: unknown; max_concurrency?: unknown };
      return Response.json(
        await env.HUB.updateProviderSettings(
          decodeURIComponent(providerSettingsMatch[1] as string),
          {
            enabled: input.enabled,
            max_concurrency: input.max_concurrency,
          },
        ),
      );
    }
    const hostSettingsMatch = /^\/api\/hosts\/([^/]+)\/settings$/.exec(url.pathname);
    if (request.method === "POST" && hostSettingsMatch) {
      const input = (await request.json()) as { enabled?: unknown; max_concurrency?: unknown };
      return Response.json(
        await env.HUB.updateHostSettings(decodeURIComponent(hostSettingsMatch[1] as string), {
          enabled: input.enabled,
          max_concurrency: input.max_concurrency,
        }),
      );
    }
    // 左の一覧からプロジェクトを隠す・戻す
    const hiddenMatch = /^\/api\/projects\/(.+)\/hidden$/.exec(url.pathname);
    if (request.method === "POST" && hiddenMatch) {
      const input = (await request.json()) as { hidden?: unknown };
      if (typeof input.hidden !== "boolean") {
        return Response.json(
          { error: { code: "validation_failed", message: "hidden は true か false です" } },
          { status: 400 },
        );
      }
      return Response.json(
        await env.HUB.setProjectHidden(decodeURIComponent(hiddenMatch[1] ?? ""), input.hidden),
      );
    }
    // FIX-58: プロジェクトの目印と表示名の変更
    const labelMatch = /^\/api\/projects\/(.+)\/label$/.exec(url.pathname);
    if (request.method === "POST" && labelMatch) {
      const input = (await request.json()) as {
        emoji?: unknown;
        display_name?: unknown;
      };
      const emoji = typeof input.emoji === "string" ? input.emoji : null;
      const displayName = typeof input.display_name === "string" ? input.display_name : null;
      return Response.json(
        await env.HUB.updateProjectLabel(decodeURIComponent(labelMatch[1] ?? ""), {
          emoji,
          display_name: displayName,
        }),
      );
    }
    // CN-29: 判断の answer の取り消し
    if (request.method === "POST" && url.pathname === "/api/unanswer") {
      const input = (await request.json()) as { ref?: unknown };
      if (typeof input.ref !== "string" || input.ref === "") {
        return Response.json(
          { error: { code: "validation_failed", message: "ref が要ります" } },
          { status: 400 },
        );
      }
      return Response.json(await env.HUB.unanswer(input.ref));
    }
    // 記憶の画面 (docs/design/memory-review.md): 開いたときだけ引く
    if (request.method === "GET" && url.pathname === "/api/memory") {
      return Response.json(await env.HUB.memoryData());
    }
    // 整理役の担当の保存: 候補に出ない組は Hub の 422 と理由をそのまま返す
    if (request.method === "POST" && url.pathname === "/api/organizer/settings") {
      const input = (await request.json().catch(() => null)) as {
        agent_id?: unknown;
        provider_id?: unknown;
        host_id?: unknown;
      } | null;
      const fields = [input?.agent_id, input?.provider_id, input?.host_id];
      if (!input || fields.some((v) => v !== null && typeof v !== "string")) {
        return Response.json(
          {
            error: {
              code: "validation_failed",
              message: "agent_id・provider_id・host_id が要ります (null か文字列)",
            },
          },
          { status: 400 },
        );
      }
      const triple = {
        agent_id: input.agent_id as string | null,
        provider_id: input.provider_id as string | null,
        host_id: input.host_id as string | null,
      };
      const result = await env.HUB.updateOrganizerSettings(triple);
      return result.ok
        ? Response.json(result)
        : Response.json(
            {
              error: {
                code: result.status === 422 ? "not_a_candidate" : "validation_failed",
                message: result.error,
              },
            },
            { status: result.status },
          );
    }
    // 「いま整理する」: Hub の POST /v1/dreaming/run と同じ。失敗は 502 で返す
    if (request.method === "POST" && url.pathname === "/api/dreaming/run") {
      try {
        return Response.json(await env.HUB.runDreaming());
      } catch (err) {
        return Response.json(
          { error: { code: "dreaming_failed", message: String(err) } },
          { status: 502 },
        );
      }
    }
    // 起動・終了ボタン: 頼めなかったら Hub の口と同じ 503 で返し、ボタンの下に理由を出させる
    if (request.method === "POST" && url.pathname === "/api/conductor/power") {
      const input = (await request.json()) as { action?: unknown };
      if (input.action !== "start" && input.action !== "stop") {
        return Response.json(
          { error: { code: "validation_failed", message: "action は start か stop です" } },
          { status: 400 },
        );
      }
      const result = await env.HUB.conductorPower(input.action);
      return Response.json(result, { status: result.ok ? 200 : 503 });
    }
    const reviewAnswerMatch = /^\/api\/memory-reviews\/(.+)\/answer$/.exec(url.pathname);
    if (request.method === "POST" && reviewAnswerMatch) {
      const input = (await request.json()) as ConsoleMemoryReviewAnswer;
      return Response.json(
        await env.HUB.answerMemoryReview(decodeURIComponent(reviewAnswerMatch[1] ?? ""), input),
      );
    }
    const instructionMatch = /^\/api\/memories\/(.+)\/instruction$/.exec(url.pathname);
    if (request.method === "POST" && instructionMatch) {
      const input = (await request.json()) as { text?: unknown };
      if (typeof input.text !== "string" || input.text.trim() === "") {
        return Response.json(
          { error: { code: "validation_failed", message: "text が要ります" } },
          { status: 400 },
        );
      }
      return Response.json(
        await env.HUB.memoryInstruction(decodeURIComponent(instructionMatch[1] ?? ""), input.text),
        { status: 201 },
      );
    }
    // 人間が記憶を足す。種類と範囲の検証は Hub の memoryCreateSchema に任せる
    if (request.method === "POST" && url.pathname === "/api/memories") {
      const input = (await request.json()) as {
        content?: unknown;
        kind?: unknown;
        scope?: unknown;
      };
      if (typeof input.content !== "string" || input.content.trim() === "") {
        return Response.json(
          { error: { code: "validation_failed", message: "content が要ります" } },
          { status: 400 },
        );
      }
      return Response.json(
        await env.HUB.addMemory({
          content: input.content.trim(),
          kind: input.kind as ConsoleMemoryCreate["kind"],
          scope: typeof input.scope === "string" ? input.scope : "",
        }),
        { status: 201 },
      );
    }
    const deleteMatch = /^\/api\/memories\/(.+)\/delete$/.exec(url.pathname);
    if (request.method === "POST" && deleteMatch) {
      return Response.json(await env.HUB.deleteMemory(decodeURIComponent(deleteMatch[1] ?? "")));
    }
    const cancelMatch = /^\/api\/tasks\/(.+)\/cancel$/.exec(url.pathname);
    if (request.method === "POST" && cancelMatch) {
      return Response.json(await env.HUB.cancelTask(decodeURIComponent(cancelMatch[1] ?? "")));
    }
    // CN-25: 変化の長い待ち受け (最大25秒で空を返す)。30秒ごとの読み直しの代わり
    if (request.method === "GET" && url.pathname === "/api/wait") {
      const changed = await env.HUB.waitForChange(25_000);
      return Response.json({ changed });
    }
    return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
  } catch (err) {
    // RPC 側の検証エラーなどは 400 として返す
    return Response.json(
      {
        error: {
          code: "validation_failed",
          message: err instanceof Error ? err.message : String(err),
        },
      },
      { status: 400 },
    );
  }
}

export default {
  fetch: (request: Request, env: ConsoleEnv) => handleConsoleRequest(request, env),
};
