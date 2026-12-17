// Hub: Cloudflare Workers + Hono (H-01)。状態と記憶の正本。自分からは何も実行しない。
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import {
  authenticate,
  createRelayAuthRecorder,
  d1RelayAuthStore,
  sha256Hex,
  verifyBearer,
} from "./auth.js";
import { connectionAllows, findDevice, isDeviceToken, isStartRequest } from "./connection-keys.js";
import type { Env, HubVariables } from "./env.js";
import { ApiError } from "./errors.js";
import { findStoredResponse, storeResponse } from "./idempotency.js";
import { configuredWebhookOrigins } from "./mcp-event-transport.js";
import { mcpRpc } from "./mcp-events.js";
import { mcpOAuthMetadata, mcpResourceMetadataPath } from "./mcp-oauth.js";
import { mcpReadPath, mcpReadRpc } from "./mcp-read.js";
import { d1MuseKeyLookup, museKeyAllows } from "./muse-keys.js";
import {
  d1OrganizerTokenLookup,
  organizerTokenAllows,
  organizerTokenRoutes,
} from "./organizer-tokens.js";
import { agentHostRoutes } from "./routes/agents-hosts.js";
import { conductorRoutes } from "./routes/conductor.js";
import { connectionRoutes, invitationRoutes } from "./routes/connections.js";
import { consoleRoutes } from "./routes/console.js";
import { deploymentRoutes } from "./routes/deployments.js";
import { dreamingRoutes } from "./routes/dreaming.js";
import { githubRoutes } from "./routes/github.js";
import { leaseRoutes } from "./routes/leases.js";
import { mediaRoutes } from "./routes/media.js";
import { memoryReviewRoutes } from "./routes/memory-reviews.js";
import { museKeyRoutes, museRoutes } from "./routes/muse.js";
import { recordRoutes } from "./routes/records.js";
import { registryRoutes } from "./routes/registry.js";
import { relayAgentRoutes, relayRoutes } from "./routes/relay.js";
import { sshRoutes } from "./routes/ssh.js";
import { externalStartRoutes, startRoutes } from "./routes/starts.js";
import { systemRoutes } from "./routes/system.js";
import { taskRoutes } from "./routes/tasks.js";
import { instructionRoutes } from "./routes/worker-instructions.js";
import { distribution } from "./runner-invitations.js";

export const HUB_VERSION = "0.1.0";

export type HubApp = Hono<{ Bindings: Env; Variables: HubVariables }>;

export function createApp(): HubApp {
  const app: HubApp = new Hono();

  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(err.toBody(), err.status as 400);
    if (err instanceof ZodError) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            // 欠けた・誤った項目の名前をメッセージに載せる (呼び出し側が何を足すかすぐ分かるように)
            message: `request body failed validation: ${[
              ...new Set(err.issues.map((i) => i.path.join(".") || "(body)")),
            ].join(", ")}`,
            details: { issues: err.issues },
          },
        },
        400,
      );
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "internal error", details: {} } }, 500);
  });

  app.use("/mcp", async (c, next) => {
    if (c.env.MCP_ENABLED !== "1") return new Response(null, { status: 404 });
    const origin = c.req.header("Origin");
    const ownOrigin = new URL(c.req.url).origin;
    if (
      origin !== undefined &&
      origin !== ownOrigin &&
      !configuredWebhookOrigins(c.env.MCP_CLIENT_ORIGINS).has(origin)
    )
      return new Response(null, { status: 403 });
    if (origin !== undefined) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin", { append: true });
      c.header("Access-Control-Expose-Headers", "WWW-Authenticate");
    }
    if (c.req.method === "OPTIONS" && origin !== undefined) {
      c.header("Access-Control-Allow-Methods", "POST, OPTIONS");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version");
      return c.body(null, 204);
    }
    if (c.req.method !== "POST") {
      c.header("Allow", "POST, OPTIONS");
      return c.body(null, 405);
    }
    return next();
  });
  app.get(mcpResourceMetadataPath, (c) => mcpOAuthMetadata(c.req.raw, c.env));
  app.post("/mcp", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 413) }), (c) =>
    mcpRpc(c.req.raw, c.env),
  );

  app.on(["GET", "DELETE"], mcpReadPath, (c) => mcpReadRpc(c.req.raw, c.env));
  app.post(mcpReadPath, bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 413) }), (c) =>
    mcpReadRpc(c.req.raw, c.env),
  );

  app.get("/install", (c) => {
    const { hub_url } = distribution(c.env);
    return c.text(
      `#!/bin/sh
set -eu
umask 077
if ! command -v node >/dev/null 2>&1 || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(Number(a<22 || a===22 && b<16))'; then
  echo "この端末には Node.js 22.16 以上が必要です。Node.js 24 を推奨します。" >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -f "$tmp/install.mjs"; rmdir "$tmp"' EXIT
curl -fsS "${hub_url}/v1/connections/bootstrap" -o "$tmp/install.mjs"
node "$tmp/install.mjs" "${hub_url}" "$@"
`,
      200,
      { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    );
  });
  app.get("/v1/connections/bootstrap", async (c) => {
    const { assets } = distribution(c.env);
    const file = await assets.fetch("https://runner.invalid/install.mjs");
    if (!file.ok) throw new ApiError("internal", "インストーラーがありません");
    return new Response(file.body, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/javascript; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  // GET /v1/health だけは認証なし (H-03)
  app.get("/v1/health", (c) => c.json({ ok: true, version: c.env.VERSION ?? HUB_VERSION }));

  // SSH 中継のエージェント接続口は Mac ごとのトークンで認証するため、
  // HUB_TOKEN のミドルウェアより前に登録する (6.13, RL-05)
  const agentV1 = new Hono<{ Bindings: Env }>();
  agentV1.route("/", relayAgentRoutes());
  agentV1.route("/", invitationRoutes());
  app.route("/v1", agentV1);

  // GitHub webhook は HUB_TOKEN ではなく署名で認証するため前に登録する (H-09)
  const githubV1 = new Hono<{ Bindings: Env }>();
  githubV1.route("/", githubRoutes());
  app.route("/v1", githubV1);

  // 外部クライアントの鍵は専用経路だけで受け付ける。
  app.route("/v1", externalStartRoutes());

  // FIX-32: relay トークンで入ったホストの記録。間引きの控えは createApp ごとに持つ
  const recordRelayAuth = createRelayAuthRecorder();

  app.use("/v1/*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    const requestRoute = isStartRequest(c.req.method, path);
    const auth = c.req.header("Authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    if (
      (requestRoute || path === "/v1/connections/self") &&
      c.env.START_REQUEST_TOKEN &&
      (await verifyBearer(auth, c.env.START_REQUEST_TOKEN))
    ) {
      c.set("principal", { kind: "request_token" });
      return next();
    }
    if (isDeviceToken(token)) {
      const key = await findDevice(c.env.DB, await sha256Hex(token));
      if (!key) throw new ApiError("unauthorized", "接続用の鍵が無効または失効しています");
      if (!(await connectionAllows(c.env, key, c.req.raw)))
        throw new ApiError("forbidden", "この用途またはホストの鍵では使えません");
      c.set("principal", key);
      // 権限の広い呼び出しの冪等キーから応答を取り出させない。
      if (key.role !== "hub" && path !== "/v1/agenda") return next();
    }
    const principal =
      c.get("principal") ??
      (await authenticate(
        auth,
        c.env,
        d1MuseKeyLookup(c.env.DB),
        d1OrganizerTokenLookup(c.env.DB),
      ));
    if (principal.kind === "muse_key") {
      // Muse の鍵は証明書・中継・ホスト鍵・道具の取得・引換だけに限る
      const path = new URL(c.req.url).pathname;
      if (!museKeyAllows(c.req.method, path, principal.hosts)) {
        throw new ApiError("forbidden", "この鍵では使えない API です");
      }
    }
    if (principal.kind === "organizer_token") {
      const path = new URL(c.req.url).pathname;
      let allowed = organizerTokenAllows(c.req.method, path);
      if (allowed && c.req.method === "PUT" && path === "/v1/artifacts") {
        // 記録は整理役の回のものだけに限るため、本文の kind まで確かめる
        const body = (await c.req.raw
          .clone()
          .json()
          .catch(() => null)) as { kind?: unknown } | null;
        allowed = body?.kind === "organizer_run";
      }
      if (!allowed) {
        throw new ApiError("forbidden", "このトークンでは使えない API です");
      }
    }
    c.set("principal", principal);
    if (principal.kind === "relay_token") {
      await recordRelayAuth(d1RelayAuthStore(c.env.DB), principal.host, {
        method: c.req.method,
        path: new URL(c.req.url).pathname,
      });
    }
    // 平文を返す口は、冪等の保存に応答を残さないため除く
    const secretPath =
      path.startsWith("/v1/connections/") ||
      ["/v1/organizer/tokens", "/v1/organizer/token", "/v1/muse-keys"].includes(path);
    // H-06: POST の冪等キー
    const headerKey =
      c.req.method === "POST" &&
      !secretPath &&
      !requestRoute &&
      !path.startsWith("/v1/runner/") &&
      !path.startsWith("/v1/monitor/") &&
      !path.startsWith("/v1/conductor/inbox/") &&
      !path.includes("/instructions")
        ? c.req.header("Idempotency-Key")
        : undefined;
    // 別の認証元や別の作業への同名の要求で、前の応答を返さない。
    const owner =
      "id" in principal
        ? principal.id
        : principal.kind === "relay_token"
          ? principal.host
          : principal.kind;
    const idempotencyKey = headerKey
      ? JSON.stringify([principal.kind, owner, path, headerKey])
      : undefined;
    if (idempotencyKey) {
      const stored = await findStoredResponse(c.env.DB, idempotencyKey);
      if (stored) {
        return c.body(stored.response, stored.status as 200, {
          "Content-Type": "application/json",
        });
      }
      await next();
      const response = c.res.clone();
      const text = await response.text();
      await storeResponse(
        c.env.DB,
        idempotencyKey,
        c.req.method,
        new URL(c.req.url).pathname,
        response.status,
        text,
      );
      return c.body(text, response.status as 200, {
        "Content-Type": response.headers.get("Content-Type") ?? "application/json",
      });
    }
    await next();
    return;
  });

  const v1 = new Hono<{ Bindings: Env }>();
  v1.route("/", registryRoutes());
  v1.route("/", agentHostRoutes());
  v1.route("/", taskRoutes());
  v1.route("/", leaseRoutes());
  v1.route("/", startRoutes());
  v1.route("/", instructionRoutes());
  v1.route("/", connectionRoutes());
  v1.route("/", recordRoutes());
  v1.route("/", deploymentRoutes());
  v1.route("/", memoryReviewRoutes());
  v1.route("/", dreamingRoutes());
  v1.route("/", organizerTokenRoutes());
  v1.route("/", systemRoutes());
  v1.route("/", sshRoutes());
  v1.route("/", relayRoutes());
  v1.route("/", consoleRoutes());
  v1.route("/", conductorRoutes());
  v1.route("/", museKeyRoutes());
  v1.route("/", museRoutes());
  v1.route("/", mediaRoutes());
  app.route("/v1", v1);

  return app;
}

const app = createApp();

export { app };
