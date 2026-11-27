// SSH 中継の入口 (6.8, 6.13)。実処理は RelayHub (Durable Object) に委ねる。
// Conductor 側 (open / up / down / close) は通常の HUB_TOKEN 認証を通る。
// エージェント側 (agent) は Mac ごとのトークンで認証するため、認証ミドルウェアの対象外にし、
// index.ts がミドルウェアより前に agentRoutes() を登録する (RL-05)。
import { Hono } from "hono";
import { verifyBearer } from "../auth.js";
import { parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";

function relayStub(env: Env, host: string): DurableObjectStub {
  if (!env.RELAY_HUB) throw new ApiError("internal", "RELAY_HUB is not configured");
  return env.RELAY_HUB.getByName(host);
}

/** RELAY_AGENT_TOKENS (ホスト名 → トークン の JSON) を読む */
export function parseRelayAgentTokens(raw: string | undefined): Record<string, string> {
  const parsed = parseJson<Record<string, unknown>>(raw, {});
  const tokens: Record<string, string> = {};
  for (const [host, value] of Object.entries(parsed)) {
    if (typeof value === "string" && value) tokens[host] = value;
  }
  return tokens;
}

/** GET /v1/relay/:host/agent — エージェントの接続口。Bearer はその Mac のトークン (定数時間比較) */
export function relayAgentRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.get("/relay/:host/agent", async (c) => {
    const host = c.req.param("host");
    const expected = parseRelayAgentTokens(c.env.RELAY_AGENT_TOKENS)[host];
    if (!expected || !(await verifyBearer(c.req.header("Authorization"), expected))) {
      throw new ApiError("unauthorized", "invalid or missing relay agent token");
    }
    return relayStub(c.env, host).fetch(c.req.raw);
  });
  return app;
}

/** Conductor 側の中継。Bearer は HUB_TOKEN (通常の認証ミドルウェアを通る) */
export function relayRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const forward = (c: { req: { raw: Request; param: (n: string) => string }; env: Env }) =>
    relayStub(c.env, c.req.param("host")).fetch(c.req.raw);
  app.post("/relay/:host/open", (c) => forward(c));
  app.get("/relay/:host/:stream/down", (c) => forward(c));
  app.post("/relay/:host/:stream/up", (c) => forward(c));
  app.post("/relay/:host/:stream/close", (c) => forward(c));
  return app;
}
