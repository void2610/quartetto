// 中継エージェントの接続の有無を D1 (relay_agent_status) で持つことの確かめ。
// 実物の RelayHub を偽の DurableObjectState で動かし、接続・close・error・掃除で
// D1 が書き換わり、/status と Console が RelayHub を呼ばずにその値を返すことを見る
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELAY_FRAME_DATA, encodeRelayFrame } from "@quartetto/core/pure/relay";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { readRelayAgentConnected, writeRelayAgentStatus } from "../src/relay-status.js";
import { RelayHub, type RelayHubState } from "../src/relay.js";
import { wrapD1Database } from "./d1-limit.js";

const HUB_TOKEN = "hub-token";
const TS = "2026-12-10T00:00:00.000Z";
let mf: Miniflare;
let db: D1Database;
let env: Env;
let relayHubCalls = 0;
const app = createApp();

async function applyMigrations(database: D1Database): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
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
  await database.batch(statements.filter((s) => s.length > 0).map((s) => database.prepare(s)));
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-relay-status-test" },
  });
  db = wrapD1Database(await mf.getD1Database("DB"));
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN,
    RELAY_AGENT_TOKENS: JSON.stringify({ "host-e": "agent-token-e" }),
    // status と Console の確かめで RelayHub が呼ばれたら数える
    RELAY_HUB: {
      getByName: () => {
        relayHubCalls += 1;
        throw new Error("RelayHub must not be called for status");
      },
    } as unknown as DurableObjectNamespace,
  };
});

afterAll(async () => {
  await mf.dispose();
});

class FakeSocket {
  closed = false;
  close(): void {
    this.closed = true;
  }
  send(): void {}
  accept(): void {}
}

class FakeCtx implements RelayHubState {
  readonly id: { name: string };
  sockets: FakeSocket[] = [];
  alarmAt: number | null = null;
  readonly storage = {
    getAlarm: async () => this.alarmAt,
    setAlarm: async (time: number) => {
      this.alarmAt = time;
    },
    deleteAlarm: async () => {
      this.alarmAt = null;
    },
  };

  constructor(host: string) {
    this.id = { name: host };
  }

  acceptWebSocket(ws: WebSocket): void {
    this.sockets.push(ws as unknown as FakeSocket);
  }

  getWebSockets(): WebSocket[] {
    return this.sockets as unknown as WebSocket[];
  }
}

// Node には WebSocketPair が無く、101 の Response も作れないので、その2つだけ差し替える
class TestResponse extends Response {
  constructor(body: BodyInit | null, init: ResponseInit & { webSocket?: WebSocket } = {}) {
    if (init.status === 101) {
      super(null, { status: 200 });
      Object.defineProperty(this, "status", { value: 101 });
      Object.defineProperty(this, "webSocket", { value: init.webSocket ?? null });
    } else {
      super(body, init);
    }
  }
}

async function acceptAgent(
  hub: RelayHub,
  host: string,
): Promise<{ status: number; server: FakeSocket }> {
  const g = globalThis as Record<string, unknown>;
  const originalPair = g.WebSocketPair;
  const originalResponse = g.Response;
  g.WebSocketPair = class {
    0 = new FakeSocket();
    1 = new FakeSocket();
  };
  g.Response = TestResponse;
  try {
    const res = await hub.fetch(
      new Request(`https://hub/v1/relay/${host}/agent`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    return {
      status: res.status,
      server: (hub as unknown as { agentSocket: FakeSocket }).agentSocket,
    };
  } finally {
    g.WebSocketPair = originalPair;
    g.Response = originalResponse;
  }
}

const statusRow = (host: string) =>
  db
    .prepare("SELECT connected, updated_at FROM relay_agent_status WHERE host = ?")
    .bind(host)
    .first<{ connected: number; updated_at: string }>();

async function statusViaHttp(host: string): Promise<unknown> {
  const res = await app.request(
    `/v1/relay/${host}/status`,
    { headers: { Authorization: `Bearer ${HUB_TOKEN}` } },
    env,
  );
  expect(res.status).toBe(200);
  return res.json();
}

describe("中継エージェントの接続の有無 (D1)", () => {
  it("接続で D1 がつながっているになり、/status と Console が DO を呼ばずに返す。close で切れているになる", async () => {
    await db
      .prepare(
        "INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, config, enabled, sort_order, created_at, updated_at) VALUES ('host-a', 'host-a', 'relay', '[]', NULL, 0, ?, 1, 10, ?, ?)",
      )
      .bind(JSON.stringify({ ssh_host: "host-a" }), TS, TS)
      .run();
    await db
      .prepare(
        "INSERT INTO executors (id, kind, name, capabilities, config, enabled, created_at, updated_at) VALUES ('exec-a', 'claude-local', 'exec-a', '[]', ?, 1, ?, ?)",
      )
      .bind(JSON.stringify({ ssh_host: "host-a" }), TS, TS)
      .run();

    const ctx = new FakeCtx("host-a");
    const hub = new RelayHub(ctx, env);
    const { status, server } = await acceptAgent(hub, "host-a");
    expect(status).toBe(101);
    const row = await statusRow("host-a");
    expect(row?.connected).toBe(1);
    expect(Date.now() - Date.parse(row?.updated_at ?? "")).toBeLessThan(60_000);

    relayHubCalls = 0;
    expect(await statusViaHttp("host-a")).toEqual({ agent_connected: true });
    const svc = createConsoleService(db);
    expect((await svc.hosts()).find((h) => h.id === "host-a")?.connected).toBe(true);
    expect((await svc.executors()).find((e) => e.id === "exec-a")?.agent_connected).toBe(true);
    expect(relayHubCalls).toBe(0);

    ctx.sockets = [];
    await hub.webSocketClose(server as unknown as WebSocket);
    expect((await statusRow("host-a"))?.connected).toBe(0);
    expect(await statusViaHttp("host-a")).toEqual({ agent_connected: false });
    expect((await svc.hosts()).find((h) => h.id === "host-a")?.connected).toBe(false);
    expect(relayHubCalls).toBe(0);
  });

  it("error で切れているになる", async () => {
    const ctx = new FakeCtx("host-b");
    const hub = new RelayHub(ctx, env);
    const { server } = await acceptAgent(hub, "host-b");
    expect((await statusRow("host-b"))?.connected).toBe(1);
    ctx.sockets = [];
    await hub.webSocketError(server as unknown as WebSocket);
    expect((await statusRow("host-b"))?.connected).toBe(0);
  });

  it("掃除 (alarm) で接続が無ければ切れているになり、残っていれば時刻を新しくする", async () => {
    const ctx = new FakeCtx("host-c");
    const hub = new RelayHub(ctx, env);
    await acceptAgent(hub, "host-c");
    expect((await statusRow("host-c"))?.connected).toBe(1);
    // close を取りこぼしたまま接続だけ消えた状態
    ctx.sockets = [];
    await hub.alarm();
    expect((await statusRow("host-c"))?.connected).toBe(0);

    // つながったまま時刻だけ古くなったら、alarm の確かめで新しくなる
    await acceptAgent(hub, "host-c");
    await writeRelayAgentStatus(db, "host-c", true, Date.now() - 11 * 60_000);
    expect(await readRelayAgentConnected(db, "host-c")).toBe(false);
    (hub as unknown as { lastStatusWriteAt: number }).lastStatusWriteAt = 0;
    await hub.alarm();
    const row = await statusRow("host-c");
    expect(row?.connected).toBe(1);
    expect(Date.now() - Date.parse(row?.updated_at ?? "")).toBeLessThan(60_000);
  });

  it("最後の時刻が無通信の期限より古ければ切れているを返す", async () => {
    await writeRelayAgentStatus(db, "host-d", true, Date.now() - 11 * 60_000);
    expect(await readRelayAgentConnected(db, "host-d")).toBe(false);
    expect(await statusViaHttp("host-d")).toEqual({ agent_connected: false });
    await writeRelayAgentStatus(db, "host-d", true, Date.now() - 9 * 60_000);
    expect(await readRelayAgentConnected(db, "host-d")).toBe(true);
    expect(await statusViaHttp("host-d")).toEqual({ agent_connected: true });
  });

  it("台の報告でつながっている・時刻が新しくなる", async () => {
    await db
      .prepare(
        "INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, config, enabled, sort_order, created_at, updated_at) VALUES ('host-e', 'host-e', 'relay', '[]', NULL, 0, '{}', 1, 10, ?, ?)",
      )
      .bind(TS, TS)
      .run();
    await writeRelayAgentStatus(db, "host-e", false, Date.now() - 60 * 60_000);
    const res = await app.request(
      "/v1/relay/host-e/report",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer agent-token-e",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ labels: ["os:linux"], tools: {} }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const row = await statusRow("host-e");
    expect(row?.connected).toBe(1);
    expect(Date.now() - Date.parse(row?.updated_at ?? "")).toBeLessThan(60_000);
  });

  it("接続中の通信で時刻が新しくなる", async () => {
    const ctx = new FakeCtx("host-f");
    const hub = new RelayHub(ctx, env);
    const { server } = await acceptAgent(hub, "host-f");
    await writeRelayAgentStatus(db, "host-f", true, Date.now() - 5 * 60_000);
    (hub as unknown as { lastStatusWriteAt: number }).lastStatusWriteAt = 0;
    const frame = encodeRelayFrame(RELAY_FRAME_DATA, "0".repeat(32), new Uint8Array([1]));
    await hub.webSocketMessage(
      server as unknown as WebSocket,
      frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer,
    );
    const row = await statusRow("host-f");
    expect(row?.connected).toBe(1);
    expect(Date.now() - Date.parse(row?.updated_at ?? "")).toBeLessThan(60_000);
  });

  it("確かめの問い合わせは主キーの索引で1行だけ読む", async () => {
    const { results } = await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT connected, updated_at FROM relay_agent_status WHERE host = ?",
      )
      .bind("host-a")
      .all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toContain("SEARCH relay_agent_status");
    expect(plan).not.toContain("SCAN relay_agent_status");
  });
});
