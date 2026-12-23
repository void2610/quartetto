import type { ConsoleApiShape } from "@quartetto/core/pure/console";
// Console の Worker (CN-01)。quartetto-console として Hub とは別に置く。
// 入口で Access の JWT を検証し (CN-02)、Hub へはサービスバインディングの RPC だけを使う (CN-03)。
// Console は HUB_TOKEN を持たない。
import type { ProjectCreateInput, ProjectSettingsInput } from "@quartetto/core/pure/project-setup";
import type { RunnerChange, WorkspaceChange } from "@quartetto/core/pure/runner-setup";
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
    if (request.method === "GET" && url.pathname === "/api/status") {
      return Response.json(await env.HUB.status(), { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "GET" && url.pathname === "/api/refusals") {
      return Response.json(await env.HUB.refusals());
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
    // Worker の録画と画像: 対話エージェントが示すリンクで開く。再生画面が Range で少しずつ読むので、そのまま Hub へ渡す
    const mediaMatch = /^\/api\/media\/(med_[0-9a-f]{16})$/.exec(url.pathname);
    if (request.method === "GET" && mediaMatch) {
      const read = await env.HUB.media(mediaMatch[1] as string, request.headers.get("Range"));
      return new Response(read.body ? new Uint8Array(read.body) : null, {
        status: read.status,
        headers: read.headers,
      });
    }
    // エージェントとマシンの優先の順の保存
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
    // エージェントとマシンの使う／使わない・同時に動かせる数の変更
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
    const projectAction = /^\/api\/projects\/(settings|create|archive)$/.exec(url.pathname)?.[1];
    if (request.method === "POST" && projectAction) {
      if (!consoleJson(request, url)) return forbidden("Console から操作してください");
      const body = await request.json();
      if (projectAction === "settings")
        return Response.json(await env.HUB.updateProject(body as ProjectSettingsInput));
      if (projectAction === "create")
        return Response.json(await env.HUB.createProject(body as ProjectCreateInput), {
          status: 201,
        });
      return Response.json(await env.HUB.archiveProject(body as { id: string; archived: boolean }));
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
