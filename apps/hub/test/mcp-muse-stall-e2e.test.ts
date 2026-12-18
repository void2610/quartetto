import { createHmac } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { deliverMcpEvents, mcpRpc } from "../src/mcp-events.js";
import { env, withRunner } from "./runner-fixture.js";

it("Muse の承認待ちと連続無応答を区別し、観測不能では通知しない", async () => {
  const project_id = "quartetto";
  const request_id = "mcp-e2e";
  const args = { project_id, request_id };
  const request = {
    ...args,
    kind: "muse",
    goal: "固定の検証結果を報告する",
    acceptance: ["検証結果を返す"],
  };
  const token = "y".repeat(43);
  const signingKey = Buffer.alloc(32, 4);
  const destination = "https://callbacks.example.com/events/runner-e2e";
  const client = "test-start";
  const expires_at = new Date(Date.now() + 7200_000).toISOString();
  await env.DB.prepare("UPDATE projects SET repo=NULL WHERE id=?").bind(project_id).run();
  const authorized = {
    ...env,
    MCP_ENABLED: "1",
    MCP_STALLED_EVENTS_ENABLED: "1",
    MCP_EVENTS_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
    MCP_WEBHOOK_ORIGINS: JSON.stringify([new URL(destination).origin]),
    MCP_EVENTS_CLIENTS: JSON.stringify([
      {
        id: "test-connector",
        token_sha256: await sha256Hex(token),
        projects: [project_id],
        start_client_id: client,
        expires_at,
      },
    ]),
    EXTERNAL_START_CLIENTS: JSON.stringify([
      {
        id: client,
        token_sha256: await sha256Hex("z".repeat(43)),
        projects: [project_id],
        kinds: ["muse"],
        expires_at,
      },
    ]),
  };
  // The real Runner process talks to the fixture server and its isolated D1 DB.
  // The fixture does not use any real AI account, provider URL, or production project.
  env.EXTERNAL_START_CLIENTS = authorized.EXTERNAL_START_CLIENTS;
  Object.assign(env, authorized, { MCP_STALLED_EVENTS_ENABLED: "1" });

  const deliveries: unknown[] = [];
  const inputs: unknown[] = [];
  const receiver: typeof fetch = async (target, init) => {
    expect(String(target)).toBe(destination);
    const wire = String(init?.body);
    const headers = new Headers(init?.headers);
    const event = JSON.parse(wire);
    const signature = createHmac("sha256", signingKey)
      .update([headers.get("webhook-id"), headers.get("webhook-timestamp"), wire].join("."))
      .digest("base64");
    expect(headers.get("webhook-signature")).toBe(`v1,${signature}`);
    if (event.type === "verification") return Response.json({ challenge: event.challenge });
    expect(headers.get("webhook-id")).toBe(event.eventId);
    if (event.name === "worker.needs_input") inputs.push(event);
    else deliveries.push(event);
    return new Response(null, { status: 204 });
  };
  const rpc = async (method: string, params: unknown) => {
    const response = await mcpRpc(
      new Request("https://test.quartetto.example/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      authorized,
      receiver,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { id: string; structuredContent: { task_id: string; worker_status: string | null } };
      error?: unknown;
    };
    expect(body.error).toBeUndefined();
    return body.result;
  };
  const tool = async (name: string, parameters: unknown) =>
    (await rpc("tools/call", { name, arguments: parameters })).structuredContent;
  const subscription = {
    name: "task.stalled",
    arguments: { project_id },
    delivery: {
      mode: "webhook",
      url: destination,
      secret: `whsec_${signingKey.toString("base64")}`,
    },
  };

  const inputSubscription = { ...subscription, name: "worker.needs_input" };

  try {
    expect((await rpc("events/subscribe", subscription)).id).toMatch(/^sub_/);
    expect((await rpc("events/subscribe", inputSubscription)).id).toMatch(/^sub_/);
    const receipts = await Promise.all([
      tool("submit_worker_start", request),
      tool("submit_worker_start", request),
    ]);
    expect(receipts).toEqual(
      Array.from({ length: 2 }, () => expect.objectContaining({ request_id, status: "pending" })),
    );

    const canonical = await externalStartId(client, request_id);
    await withRunner({ ...request, request_id: canonical }, async ({ home, poll, faults }) => {
      faults.muse = true;
      const stub = String.raw`#!/usr/bin/env python3
import json,sys
from pathlib import Path
a=json.load(sys.stdin)
args=a["args"]
url="https://muse.ai/thread/"+a["lease_id"][4:]
mode=(Path.home()/"signal").read_text()
if args[0]=="submit" or args[0]=="lookup":
    print(json.dumps(dict(task_url=url)))
elif args[0]=="status":
    if mode=="unknown":
        print(json.dumps(dict(state="needs_input",panel_state="unknown",last_messages=[])))
    elif mode=="approval":
        print(json.dumps(dict(state="needs_approval",permission_request="fixture only")))
    else:
        print(json.dumps(dict(state="needs_input",panel_status="リンク済み",busy=False,stop_visible=False,thread_open_items=0,last_messages=[])))
else:
    sys.exit(3)
`;
      await writeFile(join(home, ".local/bin/qt-muse"), stub, { mode: 0o700 });
      await writeFile(join(home, "signal"), "unknown");
      await poll();
      const t = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      const check = async (mode: string, seconds: number) => {
        await writeFile(join(home, "signal"), mode);
        vi.setSystemTime(t + seconds * 1000);
        await poll();
        await deliverMcpEvents(authorized, receiver);
      };
      try {
        await check("unknown", 0);
        await check("unknown", 660);
        expect(deliveries).toEqual([]);
        expect(inputs).toEqual([]);
        await check("approval", 690);
        await check("approval", 1350);
        expect(deliveries).toEqual([]);
        expect(inputs).toHaveLength(1);
        await check("idle", 1380);
        await check("idle", 2040);
        expect(deliveries).toEqual([]);
        for (let i = 1; i <= 10; i++) await check("idle", 2040 + 30 * i);
        // A missing observation breaks continuity even within the 45-second gap allowance.
        await check("unknown", 2355);
        for (let i = 0; i < 20; i++) await check("idle", 2370 + 30 * i);
        expect(deliveries).toEqual([]);
        await check("idle", 2970);
        expect(deliveries).toHaveLength(1);
        await check("idle", 3000);
        expect(deliveries).toHaveLength(1);
        const task = await tool("get_worker_start", args);
        expect(inputs).toEqual([
          expect.objectContaining({
            name: "worker.needs_input",
            data: expect.objectContaining({ project_id, task_id: task.task_id }),
          }),
        ]);
        expect(deliveries).toEqual([
          expect.objectContaining({
            name: "task.stalled",
            data: expect.objectContaining({ project_id, task_id: task.task_id }),
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  } finally {
    env.EXTERNAL_START_CLIENTS = undefined;
    for (const item of [subscription, inputSubscription]) {
      await rpc("events/unsubscribe", {
        name: item.name,
        arguments: item.arguments,
        delivery: { mode: "webhook", url: destination },
      });
    }
  }
}, 100_000);
