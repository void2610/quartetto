// SSH 中継の入口 (6.8, 6.13)。実処理は RelayHub (Durable Object) に委ねる。
// クライアント側 (open / up / down / close) は通常の認証 (HUB_TOKEN か relay トークン) を通る。
// エージェント側 (agent) は Mac ごとのトークンで認証するため、認証ミドルウェアの対象外にし、
// index.ts がミドルウェアより前に agentRoutes() を登録する (RL-05)。
import { hostReportSchema } from "@quartetto/core";
import { Hono } from "hono";
import { parseRelayAgentTokens, sha256Hex, verifyBearer } from "../auth.js";
import { findDevice, isDeviceToken } from "../connection-keys.js";
import { now } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { readRelayAgentConnected, writeRelayAgentStatus } from "../relay-status.js";
import { proposeRunner } from "../runner-devices.js";

function relayStub(env: Env, host: string): DurableObjectStub {
  if (!env.RELAY_HUB) throw new ApiError("internal", "RELAY_HUB is not configured");
  return env.RELAY_HUB.getByName(host);
}

async function authenticateAgent(env: Env, host: string, auth?: string) {
  const expected = parseRelayAgentTokens(env.RELAY_AGENT_TOKENS)[host];
  if (expected && (await verifyBearer(auth, expected))) return null;
  if (auth?.startsWith("Bearer ") && isDeviceToken(auth.slice(7))) {
    const key = await findDevice(env.DB, await sha256Hex(auth.slice(7)));
    if (key?.role === "relay" && key.device === host) return key.id;
  }
  throw new ApiError("unauthorized", "invalid or missing relay agent token");
}

/** GET /v1/relay/:host/agent — エージェントの接続口。Bearer はその Mac のトークン (定数時間比較) */
export function relayAgentRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/relay/:host/runner", async (c) => {
    const host = c.req.param("host");
    const id = await authenticateAgent(c.env, host, c.req.header("Authorization"));
    c.header("Cache-Control", "no-store");
    return c.json(await proposeRunner(c.env, host, id, await c.req.json().catch(() => null)));
  });
  app.get("/relay/:host/agent", async (c) => {
    const host = c.req.param("host");
    const id = await authenticateAgent(c.env, host, c.req.header("Authorization"));
    const headers = new Headers(c.req.raw.headers);
    headers.delete("Authorization");
    headers.delete("X-Quartetto-Device");
    if (id) headers.set("X-Quartetto-Device", id);
    return relayStub(c.env, host).fetch(new Request(c.req.raw, { headers }));
  });
  // 台の報告 (docs/design/agents-hosts.md)。台の行は人が作るので、無い台の報告は受けない
  app.post("/relay/:host/report", async (c) => {
    const host = c.req.param("host");
    await authenticateAgent(c.env, host, c.req.header("Authorization"));
    const input = hostReportSchema.parse(await c.req.json());
    const ts = now();
    const result = await c.env.DB.prepare(
      "UPDATE hosts SET labels = ?, labels_reported_at = ?, report = ?, report_notes = ?, updated_at = ? WHERE id = ?",
    )
      .bind(
        JSON.stringify(input.labels),
        ts,
        JSON.stringify(input.tools),
        input.notes ? JSON.stringify(input.notes) : null,
        ts,
        host,
      )
      .run();
    if ((result.meta.changes ?? 0) === 0) throw notFound("host");
    // 報告が来た台はつながっている。接続の有無の時刻もここで新しくする
    await writeRelayAgentStatus(c.env.DB, host, true);
    return c.json({ ok: true, labels: input.labels });
  });
  return app;
}

/** クライアント側の中継。Bearer は HUB_TOKEN か relay トークン (通常の認証ミドルウェアを通る。FIX-32) */
export function relayRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const forward = (c: { req: { raw: Request; param: (n: string) => string }; env: Env }) =>
    relayStub(c.env, c.req.param("host")).fetch(c.req.raw);
  // 接続の有無は D1 の relay_agent_status を読む。RelayHub (Durable Object) は呼ばない
  app.get("/relay/:host/status", async (c) =>
    c.json({ agent_connected: await readRelayAgentConnected(c.env.DB, c.req.param("host")) }),
  );
  app.post("/relay/:host/open", (c) => forward(c));
  app.get("/relay/:host/ws", (c) => forward(c));
  app.get("/relay/:host/:stream/down", (c) => forward(c));
  app.post("/relay/:host/:stream/up", (c) => forward(c));
  app.post("/relay/:host/:stream/close", (c) => forward(c));
  return app;
}
