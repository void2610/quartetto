import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { addEvent } from "../src/db/helpers.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/errors.js";
import { RelayCore } from "../src/relay-core.js";
import { writeRelayAgentStatus } from "../src/relay-status.js";
import { wrapD1Database } from "./d1-limit.js";

const HUB_TOKEN = "hub-token";
const AGENT_TOKEN = "agent-token-mac-b";

// RelayHub (Durable Object) の代役。実物の relay.ts と同じ契約で RelayCore を叩く。
class FakeRelayHub {
  readonly core: RelayCore;
  agentConnectedFlag = false;
  statusCalls = 0;

  constructor(
    private readonly db: D1Database,
    private readonly host: string,
  ) {
    this.core = new RelayCore({
      host,
      sendToAgent: () => this.agentConnectedFlag,
      recordEvent: async (type, payload) => {
        await addEvent(db, {}, type, payload);
      },
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const parts = segments[0] === "v1" ? segments.slice(1) : segments;
    try {
      if (parts[2] === "agent") {
        this.agentConnectedFlag = true;
        this.core.setAgentConnected(true);
        // 実物の RelayHub と同じく、接続を D1 に書く
        await writeRelayAgentStatus(this.db, this.host, true);
        return new Response("agent-connected");
      }
      if (parts[2] === "status") {
        this.statusCalls += 1;
        return Response.json({ agent_connected: this.core.isAgentConnected() });
      }
      if (parts[2] === "open") {
        const { stream } = await this.core.openStream();
        return Response.json({ stream });
      }
      const streamId = parts[2] ?? "";
      if (parts[3] === "up") {
        const data = new Uint8Array(await req.arrayBuffer());
        const result = this.core.up(streamId, Number(url.searchParams.get("seq") ?? ""), data);
        return Response.json({ ok: true, duplicate: result.duplicate });
      }
      if (parts[3] === "down") {
        const read = this.core.readDown(streamId, Number(url.searchParams.get("from") ?? "0"));
        const total = read.chunks.reduce((a, c) => a + c.length, 0);
        const body = new Uint8Array(total);
        let off = 0;
        for (const chunk of read.chunks) {
          body.set(chunk, off);
          off += chunk.length;
        }
        return new Response(body);
      }
      if (parts[3] === "close") {
        const counts = await this.core.closeStream(streamId);
        return Response.json({ ok: true, ...counts });
      }
      throw new ApiError("not_found", "relay route not found");
    } catch (err) {
      if (err instanceof ApiError) return Response.json(err.toBody(), { status: err.status });
      throw err;
    }
  }
}

let mf: Miniflare;
let env: Env;
const hubs = new Map<string, FakeRelayHub>();
const app = createApp();

function hubFor(host: string): FakeRelayHub {
  let hub = hubs.get(host);
  if (!hub) {
    hub = new FakeRelayHub(env.DB, host);
    hubs.set(host, hub);
  }
  return hub;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-relay-test" },
  });
  const db = wrapD1Database(await mf.getD1Database("DB"));
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const sql = [
    await readFile(join(migrationsDir, "0001_init.sql"), "utf8"),
    await readFile(join(migrationsDir, "0002_github_webhook.sql"), "utf8"),
    await readFile(join(migrationsDir, "0014_muse_keys.sql"), "utf8"),
    await readFile(join(migrationsDir, "0041_relay_agent_status.sql"), "utf8"),
    await readFile(join(migrationsDir, "0053_organizer_tokens.sql"), "utf8"),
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
  env = {
    DB: db,
    HUB_TOKEN,
    RELAY_AGENT_TOKENS: JSON.stringify({ "mac-b": AGENT_TOKEN }),
    RELAY_HUB: {
      getByName: (host: string) => hubFor(host),
    } as unknown as DurableObjectNamespace,
  };
});

afterAll(async () => {
  await mf.dispose();
});

async function call(
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<{ status: number; text: string; body: unknown }> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

describe("SSH 中継の入口 (6.13, RL-04, RL-05)", () => {
  it("エージェント接続口はその Mac のトークンだけを受ける (HUB_TOKEN では開かない)", async () => {
    expect((await call("/v1/relay/mac-b/agent")).status).toBe(401);
    expect((await call("/v1/relay/mac-b/agent", {}, "wrong-token")).status).toBe(401);
    expect((await call("/v1/relay/mac-b/agent", {}, HUB_TOKEN)).status).toBe(401);
    const ok = await call("/v1/relay/mac-b/agent", {}, AGENT_TOKEN);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe("agent-connected");
  });

  it("Conductor 側は HUB_TOKEN か relay トークンが要る (FIX-32)", async () => {
    expect((await call("/v1/relay/mac-b/open", { method: "POST" })).status).toBe(401);
    expect((await call("/v1/relay/mac-b/open", { method: "POST" }, "wrong-token")).status).toBe(
      401,
    );
    // relay トークンは認証を通る。未接続の mac-a なので 503 になり、stream は開かない
    const viaRelayToken = await call("/v1/relay/mac-a/open", { method: "POST" }, AGENT_TOKEN);
    expect(viaRelayToken.status).toBe(503);
  });

  it("エージェント未接続のホストは open が 503 agent_offline", async () => {
    const res = await call("/v1/relay/mac-a/open", { method: "POST" }, HUB_TOKEN);
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe("agent_offline");
  });

  it("open → up → down → close が通り、relay.open / relay.close が記録される", async () => {
    const hub = hubFor("mac-b");
    expect(hub.core.isAgentConnected()).toBe(true); // 前のテストで接続済み

    const opened = await call("/v1/relay/mac-b/open", { method: "POST" }, HUB_TOKEN);
    expect(opened.status).toBe(200);
    const stream = (opened.body as { stream: string }).stream;
    expect(stream).toMatch(/^[0-9a-f]{32}$/);

    const up = await call(
      `/v1/relay/mac-b/${stream}/up?seq=0`,
      { method: "POST", body: new TextEncoder().encode("ls\n") },
      HUB_TOKEN,
    );
    expect(up.status).toBe(200);

    // sshd 側からの出力を模す
    hub.core.agentData(stream, new TextEncoder().encode("file.txt\n"));
    const down = await call(`/v1/relay/mac-b/${stream}/down?from=0`, {}, HUB_TOKEN);
    expect(down.status).toBe(200);
    expect(down.text).toBe("file.txt\n");

    const closed = await call(`/v1/relay/mac-b/${stream}/close`, { method: "POST" }, HUB_TOKEN);
    expect(closed.status).toBe(200);
    expect((closed.body as { bytes_up: number }).bytes_up).toBe(3);
    expect((closed.body as { bytes_down: number }).bytes_down).toBe(9);

    const events = await env.DB.prepare(
      "SELECT type FROM events WHERE type IN ('relay.open', 'relay.close') ORDER BY seq",
    ).all<{ type: string }>();
    expect(events.results.map((r) => r.type)).toEqual(["relay.open", "relay.close"]);
  });

  it("GET /v1/relay/:host/status は D1 の接続の有無を返し、RelayHub を呼ばない (CN-23)", async () => {
    const connectedRes = await call("/v1/relay/mac-b/status", {}, HUB_TOKEN);
    expect(connectedRes.status).toBe(200);
    expect(connectedRes.body).toEqual({ agent_connected: true });
    const disconnectedRes = await call("/v1/relay/mac-a/status", {}, HUB_TOKEN);
    expect(disconnectedRes.status).toBe(200);
    expect(disconnectedRes.body).toEqual({ agent_connected: false });
    expect((await call("/v1/relay/mac-b/status")).status).toBe(401);
    // 接続の確かめで Durable Object を起こしていない
    expect(hubFor("mac-b").statusCalls).toBe(0);
    expect(hubFor("mac-a").statusCalls).toBe(0);
  });

  it("無い stream への up は 404", async () => {
    const res = await call(
      `/v1/relay/mac-b/${"0".repeat(32)}/up?seq=0`,
      { method: "POST", body: new Uint8Array([1]) },
      HUB_TOKEN,
    );
    expect(res.status).toBe(404);
  });
});
