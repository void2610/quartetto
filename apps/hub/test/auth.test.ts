import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  RELAY_AUTH_RECORD_INTERVAL_MS,
  authenticate,
  createRelayAuthRecorder,
  parseRelayAgentTokens,
} from "../src/auth.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/errors.js";
import { wrapD1Database } from "./d1-limit.js";

const HUB_TOKEN = "hub-token";
const MAC_A_TOKEN = "relay-token-mac-a";
const MAC_B_TOKEN = "relay-token-mac-b";
const RELAY_AGENT_TOKENS = JSON.stringify({ "mac-a": MAC_A_TOKEN, "mac-b": MAC_B_TOKEN });

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("拒否されませんでした");
}

describe("authenticate (H-03, FIX-32)", () => {
  const secrets = { HUB_TOKEN, RELAY_AGENT_TOKENS };

  it("HUB_TOKEN は hub_token として通る", async () => {
    expect(await authenticate(`Bearer ${HUB_TOKEN}`, secrets)).toEqual({ kind: "hub_token" });
  });

  it("RELAY_AGENT_TOKENS のいずれかは、そのホストの relay_token として通る", async () => {
    expect(await authenticate(`Bearer ${MAC_A_TOKEN}`, secrets)).toEqual({
      kind: "relay_token",
      host: "mac-a",
    });
    expect(await authenticate(`Bearer ${MAC_B_TOKEN}`, secrets)).toEqual({
      kind: "relay_token",
      host: "mac-b",
    });
  });

  it("一致しないトークン・Bearer でないヘッダー・ヘッダーなしは unauthorized", async () => {
    for (const header of ["Bearer nope", `Basic ${HUB_TOKEN}`, MAC_A_TOKEN, undefined]) {
      const err = await rejection(authenticate(header, secrets));
      expect(err.code).toBe("unauthorized");
    }
  });

  it("relay トークンの前方一致や大文字小文字違いは通らない", async () => {
    for (const token of ["relay-token-m", `${MAC_A_TOKEN}x`, MAC_A_TOKEN.toUpperCase()]) {
      const err = await rejection(authenticate(`Bearer ${token}`, secrets));
      expect(err.code).toBe("unauthorized");
    }
  });

  it("HUB_TOKEN が無くても relay トークンだけで認証できる", async () => {
    expect(await authenticate(`Bearer ${MAC_A_TOKEN}`, { RELAY_AGENT_TOKENS })).toEqual({
      kind: "relay_token",
      host: "mac-a",
    });
  });

  it("HUB_TOKEN も relay トークンも無ければ internal", async () => {
    const err = await rejection(authenticate(`Bearer ${HUB_TOKEN}`, {}));
    expect(err.code).toBe("internal");
  });

  it("RELAY_AGENT_TOKENS が壊れた JSON や配列なら relay トークンは無いものとして扱う", async () => {
    for (const raw of [
      "{not json",
      JSON.stringify([MAC_A_TOKEN]),
      JSON.stringify({ "mac-a": "" }),
    ]) {
      expect(parseRelayAgentTokens(raw)).toEqual({});
      const err = await rejection(
        authenticate(`Bearer ${MAC_A_TOKEN}`, { HUB_TOKEN, RELAY_AGENT_TOKENS: raw }),
      );
      expect(err.code).toBe("unauthorized");
    }
  });
});

describe("createRelayAuthRecorder (FIX-32)", () => {
  function memoryStore() {
    const events: { type: string; payload: Record<string, unknown>; at: string }[] = [];
    let queries = 0;
    let clock = new Date(0);
    return {
      events,
      get queries() {
        return queries;
      },
      setClock(d: Date) {
        clock = d;
      },
      store: {
        hasRecentEvent: async (host: string, since: string) => {
          queries += 1;
          return events.some((e) => e.payload.host === host && e.at > since);
        },
        addEvent: async (type: string, payload: Record<string, unknown>) => {
          events.push({ type, payload, at: clock.toISOString() });
        },
      },
    };
  }

  it("同じホストは間隔ごとに1回だけ記録し、別のホストは別に記録する", async () => {
    const mem = memoryStore();
    const record = createRelayAuthRecorder();
    const t0 = new Date("2026-11-28T00:00:00.000Z");
    const req = { method: "GET", path: "/v1/summary" };
    mem.setClock(t0);
    expect(await record(mem.store, "mac-a", req, t0)).toBe(true);
    expect(await record(mem.store, "mac-a", req, new Date(t0.getTime() + 60_000))).toBe(false);
    expect(await record(mem.store, "mac-b", req, new Date(t0.getTime() + 60_000))).toBe(true);
    const later = new Date(t0.getTime() + RELAY_AUTH_RECORD_INTERVAL_MS + 1);
    mem.setClock(later);
    expect(await record(mem.store, "mac-a", req, later)).toBe(true);
    expect(mem.events.map((e) => [e.type, e.payload.host])).toEqual([
      ["auth.relay_token", "mac-a"],
      ["auth.relay_token", "mac-b"],
      ["auth.relay_token", "mac-a"],
    ]);
    expect(mem.events[0]?.payload).toEqual({ host: "mac-a", method: "GET", path: "/v1/summary" });
  });

  it("isolate の控えが無くても、直近の記録が D1 にあれば書かない", async () => {
    const mem = memoryStore();
    const t0 = new Date("2026-11-28T00:00:00.000Z");
    mem.setClock(t0);
    await createRelayAuthRecorder()(mem.store, "mac-a", { method: "GET", path: "/" }, t0);
    // 別の isolate (新しい recorder) から間隔内に来た場合
    const other = createRelayAuthRecorder();
    const soon = new Date(t0.getTime() + 5_000);
    expect(await other(mem.store, "mac-a", { method: "GET", path: "/" }, soon)).toBe(false);
    expect(mem.events).toHaveLength(1);
  });

  it("isolate の控えが新しい間は D1 に問い合わせない", async () => {
    const mem = memoryStore();
    const record = createRelayAuthRecorder();
    const t0 = new Date("2026-11-28T00:00:00.000Z");
    for (let i = 0; i < 5; i++) {
      await record(mem.store, "mac-a", { method: "GET", path: "/" }, new Date(t0.getTime() + i));
    }
    expect(mem.queries).toBe(1);
  });
});

describe("Hub の認証ミドルウェア (H-03, FIX-32)", () => {
  let mf: Miniflare;
  let env: Env;
  const app = createApp();

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "quartetto-auth-test" },
    });
    const db = wrapD1Database(await mf.getD1Database("DB"));
    const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
    const sql = [
      await readFile(join(migrationsDir, "0001_init.sql"), "utf8"),
      await readFile(join(migrationsDir, "0002_github_webhook.sql"), "utf8"),
      await readFile(join(migrationsDir, "0014_muse_keys.sql"), "utf8"),
      await readFile(join(migrationsDir, "0020_read_cost.sql"), "utf8"),
      await readFile(join(migrationsDir, "0022_executor_sort_order.sql"), "utf8"),
      await readFile(join(migrationsDir, "0034_agents_hosts.sql"), "utf8"),
      await readFile(join(migrationsDir, "0042_providers.sql"), "utf8"),
    ].join("\n");
    const statements: string[] = [];
    let current = "";
    let inTrigger = false;
    for (const line of sql.split("\n")) {
      current += `${line}\n`;
      if (/CREATE TRIGGER/i.test(line)) inTrigger = true;
      if (line.trimEnd().endsWith(";")) {
        if (inTrigger && !/^\s*END;/.test(line)) continue;
        inTrigger = false;
        statements.push(current.trim().replace(/;$/, ""));
        current = "";
      }
    }
    await db.batch(statements.filter((s) => s.length > 0).map((s) => db.prepare(s)));
    env = { DB: db, HUB_TOKEN, RELAY_AGENT_TOKENS };
  });

  afterAll(async () => {
    await mf.dispose();
  });

  async function get(path: string, token?: string): Promise<{ status: number; body: unknown }> {
    const headers = new Headers();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const res = await app.request(path, { headers }, env);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function relayAuthEvents(): Promise<Record<string, unknown>[]> {
    const out = await get("/v1/events?after=0&limit=500", HUB_TOKEN);
    const items = (out.body as { items: { type: string; payload: Record<string, unknown> }[] })
      .items;
    return items.filter((e) => e.type === "auth.relay_token").map((e) => e.payload);
  }

  it("HUB_TOKEN で通り、auth.relay_token は記録しない", async () => {
    expect((await get("/v1/projects", HUB_TOKEN)).status).toBe(200);
    expect(await relayAuthEvents()).toEqual([]);
  });

  it("relay トークンで通り、そのホストを auth.relay_token に1回だけ記録する", async () => {
    expect((await get("/v1/projects", MAC_A_TOKEN)).status).toBe(200);
    expect((await get("/v1/summary", MAC_A_TOKEN)).status).toBe(200);
    expect(await relayAuthEvents()).toEqual([
      { host: "mac-a", method: "GET", path: "/v1/projects" },
    ]);
  });

  it("一致しないトークンは 401 で何も記録しない", async () => {
    const before = (await relayAuthEvents()).length;
    const res = await get("/v1/projects", "wrong-token");
    expect(res.status).toBe(401);
    expect((res.body as { error: { code: string } }).error.code).toBe("unauthorized");
    expect((await get("/v1/projects")).status).toBe(401);
    expect(await relayAuthEvents()).toHaveLength(before);
  });

  it("中継エージェントの入口は従来どおり、そのホスト自身のトークンだけを受ける", async () => {
    const res = await get("/v1/relay/mac-b/agent", MAC_A_TOKEN);
    expect(res.status).toBe(401);
  });

  it("health は認証なしのまま", async () => {
    expect((await get("/v1/health")).status).toBe(200);
  });
});
