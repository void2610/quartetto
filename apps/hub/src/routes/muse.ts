// Muse 専用の鍵の発行・取り消しと、その鍵で Muse の VM が使う経路 (ホスト鍵・道具の取得)。
import { relayHostOf } from "@quartetto/core";
import { Hono } from "hono";
import { z } from "zod";
import { parseJson } from "../db/helpers.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { MUSE_TOOL_SOURCE } from "../generated/muse-tool.js";
import { issueMuseKey, listMuseKeys, revokeMuseKey, setMuseKeyHosts } from "../muse-keys.js";

type MuseApp = Hono<{ Bindings: Env; Variables: HubVariables }>;

const hostsSchema = z
  .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/))
  .min(1)
  .max(20);

const issueSchema = z.object({
  name: z.string().min(1).max(100),
  hosts: hostsSchema,
});

/** 道具に焼き込む Hub の URL の置き場所。道具のソースにはこの文字列が1度だけ現れる */
export const MUSE_TOOL_HUB_URL_PLACEHOLDER = "__QUARTETTO_HUB_URL__";

/** 鍵の発行・一覧・取り消し。Muse の鍵自身では呼べない (認証のミドルウェアが 403 にする) */
export function museKeyRoutes(): MuseApp {
  const app: MuseApp = new Hono();

  app.post("/muse-keys", async (c) => {
    const body = issueSchema.parse(await c.req.json().catch(() => null));
    const issued = await issueMuseKey(c.env.DB, body.name, [...new Set(body.hosts)]);
    c.header("Cache-Control", "no-store");
    return c.json(issued, 201);
  });

  app.get("/muse-keys", async (c) => c.json({ items: await listMuseKeys(c.env.DB) }));

  app.post("/muse-keys/:id/hosts", async (c) => {
    const body = z.object({ hosts: hostsSchema }).parse(await c.req.json().catch(() => null));
    const row = await setMuseKeyHosts(c.env.DB, c.req.param("id"), [...new Set(body.hosts)]);
    if (!row) throw notFound("muse key");
    return c.json(row);
  });

  app.post("/muse-keys/:id/revoke", async (c) => {
    const row = await revokeMuseKey(c.env.DB, c.req.param("id"));
    if (!row) throw notFound("muse key");
    return c.json(row);
  });

  return app;
}

interface HostOut {
  host: string;
  user: string;
  host_key: string;
}

export function museRoutes(): MuseApp {
  const app: MuseApp = new Hono();

  // 接続に要る host・ユーザー・ホスト鍵。Muse の鍵では、その鍵に許した host だけを返す
  app.get("/muse/hosts", async (c) => {
    const principal = c.get("principal");
    const allowed = principal?.kind === "muse_key" ? new Set(principal.hosts) : null;
    // 止めた executor も返す (止めるのは Worker の配り先から外すためで、鍵に許した Mac へ入る道は残す)
    const { results } = await c.env.DB.prepare(
      "SELECT config FROM executors ORDER BY enabled DESC, id",
    ).all<{ config: string }>();
    const byHost = new Map<string, HostOut>();
    for (const row of results) {
      const config = parseJson<Record<string, unknown>>(row.config, {});
      const host = relayHostOf(config);
      const { ssh_user: user, ssh_host_key: hostKey } = config;
      if (!host || typeof user !== "string" || typeof hostKey !== "string") continue;
      if (!host || !user || !hostKey || byHost.has(host)) continue;
      if (allowed && !allowed.has(host)) continue;
      byHost.set(host, { host, user, host_key: hostKey });
    }
    return c.json({ items: [...byHost.values()] });
  });

  app.get("/muse/tool", (c) => {
    if (!MUSE_TOOL_SOURCE) throw new ApiError("internal", "道具が組み込まれていません");
    const origin = new URL(c.req.url).origin;
    c.header("Cache-Control", "no-store");
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(MUSE_TOOL_SOURCE.replace(MUSE_TOOL_HUB_URL_PLACEHOLDER, () => origin));
  });

  return app;
}
