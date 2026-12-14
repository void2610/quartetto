import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

const TOKEN = "test-token";
const RELAY_TOKEN = "relay-token-a";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

describe("整理役のトークン (organizer_tokens)", () => {
  let mf: Miniflare;
  let env: Env;
  let museKey: string;

  const req = async (path: string, init: RequestInit = {}, token = TOKEN) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await app.request(path, { ...init, headers }, env);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Body };
  };
  const post = (path: string, body: unknown, token?: string) =>
    req(path, { method: "POST", body: JSON.stringify(body) }, token);
  const issue = async (delivery: "direct" | "redeem") => {
    const res = await post("/v1/organizer/tokens", { lease_id: "lse_test", delivery });
    expect(res.status).toBe(201);
    return res.body as Body;
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "organizer-tokens-test" },
    });
    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    env = {
      DB: db,
      HUB_TOKEN: TOKEN,
      RELAY_AGENT_TOKENS: JSON.stringify({ "host-a": RELAY_TOKEN }),
    } as Env;
    const issued = await post("/v1/muse-keys", { name: "test", hosts: ["host-a"] });
    expect(issued.status).toBe(201);
    museKey = issued.body.key as string;
    const journal = await req("/v1/journal/2026-01-01", {
      method: "PUT",
      body: JSON.stringify({ summary: "確かめ" }),
    });
    expect(journal.status).toBe(200);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("direct の発行は平文を1度だけ返し、表には SHA-256 だけが残る", async () => {
    const before = Date.now();
    const issued = await issue("direct");
    expect(issued.token).toMatch(/^qto_/);
    const ttl = Date.parse(issued.expires_at) - before;
    expect(ttl).toBeGreaterThan(2 * 60 * 60_000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(2 * 60 * 60_000 + 60_000);
    const row = await env.DB.prepare("SELECT * FROM organizer_tokens WHERE id = ?")
      .bind(issued.id)
      .first<Record<string, unknown>>();
    expect(row?.token_hash).toBe(await sha256Hex(issued.token));
    expect(row?.lease_id).toBe("lse_test");
    expect(row?.revoked_at).toBeNull();
    expect(row?.redeem_code_hash).toBeNull();
    expect(row?.redeemed_at).toBeNull();
    expect(JSON.stringify(row)).not.toContain(issued.token);
  });

  it("冪等キーを付けても平文の応答を保存しない", async () => {
    const init = {
      method: "POST",
      headers: { "Idempotency-Key": "organizer-token-test" },
      body: JSON.stringify({ lease_id: "lse_test", delivery: "direct" }),
    };
    const first = await req("/v1/organizer/tokens", init);
    const second = await req("/v1/organizer/tokens", init);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.token).not.toBe(first.body.token);
    const stored = await env.DB.prepare(
      "SELECT response FROM idempotency WHERE key = 'organizer-token-test'",
    ).first();
    expect(stored).toBeNull();
  });

  it("通す口と止める口が指示書の curl の範囲に限る", async () => {
    const { token } = await issue("direct");
    const memory = {
      scope: "global",
      kind: "fact",
      content: "整理役のトークンの確かめ",
      source: "organizer:extract",
      source_kind: "human",
    };
    const created = await post("/v1/memories", memory, token);
    expect(created.status).toBe(201);
    const memoryId = created.body.id as string;

    const allowed: [string, RequestInit][] = [
      ["/v1/artifacts?kind=organizer_run&order=created&limit=1", {}],
      ["/v1/artifacts?kind=dreaming_proposal&limit=1", {}],
      ["/v1/memories?status=active&touch=false", {}],
      ["/v1/memories?status=superseded&touch=false", {}],
      ["/v1/memories?status=deleted&touch=false", {}],
      ["/v1/memory-reviews?status=answered", {}],
      ["/v1/memory-reviews?status=open", {}],
      ["/v1/utterances?since=2026-01-01T00:00:00.000Z", {}],
      ["/v1/console/messages", {}],
      ["/v1/agenda", {}],
      ["/v1/journal/2026-01-01", {}],
      [
        `/v1/memories/${memoryId}/supersede`,
        {
          method: "POST",
          body: JSON.stringify({ ...memory, content: "置き換えた記憶", reason: "確かめ" }),
        },
      ],
    ];
    for (const [path, init] of allowed) {
      const res = await req(path, init, token);
      expect(res.status, path).toBeLessThan(400);
    }

    const second = await post("/v1/memories", { ...memory, content: "2件目の記憶" }, token);
    expect(second.status).toBe(201);
    const patched = await req(
      `/v1/memories/${second.body.id}`,
      { method: "PATCH", body: JSON.stringify({ status: "superseded", reason: "確かめ" }) },
      token,
    );
    expect(patched.status).toBe(200);

    const third = await post("/v1/memories", { ...memory, content: "3件目の記憶" }, token);
    const review = await post(
      "/v1/memory-reviews",
      {
        kind: "stale",
        scope: "global",
        title: "古いかもしれない記憶",
        why: "確かめ",
        memory_ids: [third.body.id],
      },
      token,
    );
    expect(review.status).toBe(201);
    await env.DB.prepare("UPDATE memory_reviews SET status = 'answered' WHERE id = ?")
      .bind(review.body.id)
      .run();
    const applied = await post(`/v1/memory-reviews/${review.body.id}/applied`, {}, token);
    expect(applied.status).toBe(200);

    const run = await req(
      "/v1/artifacts",
      {
        method: "PUT",
        body: JSON.stringify({
          kind: "organizer_run",
          ref: "organizer:2026-01-01T00:00",
          data: { extracted: [], changed: [], reviews: [] },
        }),
      },
      token,
    );
    expect(run.status).toBe(200);

    const denied: [string, RequestInit][] = [
      ["/v1/agenda", { method: "POST", body: JSON.stringify({}) }],
      ["/v1/agenda/agd_0000000000000000", { method: "PATCH", body: JSON.stringify({}) }],
      ["/v1/console/messages", { method: "POST", body: JSON.stringify({}) }],
      ["/v1/console/messages/con_0000000000000000/pick", { method: "POST", body: "{}" }],
      ["/v1/tasks", {}],
      ["/v1/leases/lse_test/release", { method: "POST", body: "{}" }],
      ["/v1/leases", { method: "POST", body: "{}" }],
      ["/v1/dreaming/latest", {}],
      ["/v1/dreaming/run", { method: "POST", body: "{}" }],
      ["/v1/organizer/settings", {}],
      ["/v1/journal", {}],
      ["/v1/journal/2026-01-01", { method: "PUT", body: "{}" }],
      ["/v1/utterances", { method: "POST", body: "{}" }],
      [`/v1/memory-reviews/${review.body.id}/answer`, { method: "POST", body: "{}" }],
      [`/v1/memories/${third.body.id}/instruction`, { method: "POST", body: "{}" }],
      [
        "/v1/artifacts",
        {
          method: "PUT",
          body: JSON.stringify({ kind: "note", ref: "note:1", data: {} }),
        },
      ],
    ];
    for (const [path, init] of denied) {
      const res = await req(path, init, token);
      expect(res.status, path).toBe(403);
    }
  });

  it("期限切れと取り消し後は 401 になる", async () => {
    const expired = await issue("direct");
    await env.DB.prepare("UPDATE organizer_tokens SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), expired.id)
      .run();
    expect((await req("/v1/memories?touch=false", {}, expired.token)).status).toBe(401);

    const revoked = await issue("direct");
    const first = await post(`/v1/organizer/tokens/${revoked.id}/revoke`, {});
    expect(first.status).toBe(200);
    const second = await post(`/v1/organizer/tokens/${revoked.id}/revoke`, {});
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect((await req("/v1/memories?touch=false", {}, revoked.token)).status).toBe(401);
  });

  it("引換コードは Muse の鍵で1回だけ使え、2回目は 401 になる", async () => {
    const issued = await issue("redeem");
    expect(issued.token).toBeUndefined();
    expect(issued.redeem_code).toMatch(/^qtr_/);
    const row = await env.DB.prepare("SELECT * FROM organizer_tokens WHERE id = ?")
      .bind(issued.id)
      .first<Record<string, unknown>>();
    expect(row?.token_hash).toBeNull();
    expect(row?.redeem_code_hash).toBe(await sha256Hex(issued.redeem_code));
    expect(JSON.stringify(row)).not.toContain(issued.redeem_code);

    expect((await post("/v1/organizer/token", { code: issued.redeem_code })).status).toBe(403);
    expect(
      (await post("/v1/organizer/token", { code: issued.redeem_code }, RELAY_TOKEN)).status,
    ).toBe(403);

    const redeemed = await post("/v1/organizer/token", { code: issued.redeem_code }, museKey);
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.token).toMatch(/^qto_/);
    expect(redeemed.body.expires_at).toBe(issued.expires_at);
    expect((await req("/v1/memories?touch=false", {}, redeemed.body.token)).status).toBe(200);

    const again = await post("/v1/organizer/token", { code: issued.redeem_code }, museKey);
    expect(again.status).toBe(401);
    const wrong = await post("/v1/organizer/token", { code: "qtr_wrong" }, museKey);
    expect(wrong.status).toBe(401);
  });

  it("期限切れ・取り消し済みの引換コードは 401 になる", async () => {
    const expired = await issue("redeem");
    await env.DB.prepare("UPDATE organizer_tokens SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), expired.id)
      .run();
    expect((await post("/v1/organizer/token", { code: expired.redeem_code }, museKey)).status).toBe(
      401,
    );

    const revoked = await issue("redeem");
    expect((await post(`/v1/organizer/tokens/${revoked.id}/revoke`, {})).status).toBe(200);
    expect((await post("/v1/organizer/token", { code: revoked.redeem_code }, museKey)).status).toBe(
      401,
    );
  });

  it("発行と取り消しは HUB_TOKEN 以外では 403 になる", async () => {
    const { id, token } = await issue("direct");
    for (const other of [token, museKey, RELAY_TOKEN]) {
      expect(
        (await post("/v1/organizer/tokens", { lease_id: "lse_test", delivery: "direct" }, other))
          .status,
      ).toBe(403);
      expect((await post(`/v1/organizer/tokens/${id}/revoke`, {}, other)).status).toBe(403);
    }
    expect((await req("/v1/memories?touch=false", {}, token)).status).toBe(200);
  });
});
