import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { deliverMcpEvents, mcpRpc } from "../src/mcp-events.js";
import { call, env, withRunner } from "./runner-fixture.js";

it("MCP の依頼を再送し Runner を再起動しても、作業と完了通知は一度だけ", async () => {
  const project_id = "quartetto";
  const request_id = "mcp-e2e";
  const args = { project_id, request_id };
  const request = {
    ...args,
    kind: "codex",
    goal: "固定の検証結果を報告する",
    acceptance: ["検証結果を返す"],
  };
  const artifact = "https://claude.ai/artifact/QuartettoFixtureReport";
  const token = "y".repeat(43);
  const signingKey = Buffer.alloc(32, 4);
  const destination = "https://callbacks.example.com/events/runner-e2e";
  const client = "test-start";
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  const authorized = {
    ...env,
    MCP_ENABLED: "1",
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
        kinds: ["codex"],
        expires_at,
      },
    ]),
  };
  // The real Runner process talks to the fixture server and its isolated D1 DB.
  // The fixture does not use any real AI account, provider URL, or production project.
  env.EXTERNAL_START_CLIENTS = authorized.EXTERNAL_START_CLIENTS;
  const deliveries: unknown[] = [];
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
    deliveries.push(event);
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
    name: "task.completed",
    arguments: { project_id },
    delivery: {
      mode: "webhook",
      url: destination,
      secret: `whsec_${signingKey.toString("base64")}`,
    },
  };

  try {
    expect((await rpc("events/subscribe", subscription)).id).toMatch(/^sub_/);
    const receipts = await Promise.all([
      tool("submit_worker_start", request),
      tool("submit_worker_start", request),
    ]);
    expect(receipts).toEqual(
      Array.from({ length: 2 }, () => expect.objectContaining({ request_id, status: "pending" })),
    );

    const canonical = await externalStartId(client, request_id);
    await withRunner({ ...request, request_id: canonical }, async ({ home, poll }) => {
      const stub = [
        "#!/bin/sh",
        'if [ "$1" = "--help" ]; then echo exec; exit 0; fi',
        'echo start >> "$HOME/starts"',
        'echo \'{"type":"thread.started","thread_id":"fixture-thread"}\'',
        'cat > "$HOME/brief"',
        'i=0; while [ ! -e "$HOME/done" ] && [ "$i" -lt 300 ]; do i=$((i+1)); sleep 0.1; done',
        'lease=$(sed -n "1s/^QT-LEASE: //p" "$HOME/brief")',
        'task=$(sed -n "2s/^QT-TASK: //p" "$HOME/brief")',
        'while [ "$1" != "-o" ] && [ "$#" -gt 0 ]; do shift; done',
        `printf \'qt-report\\n{"lease_id":"%s","task_id":"%s","status":"done","summary":"fixture passed","artifacts":[{"kind":"doc","ref":"%s"}]}\\n\' "$lease" "$task" "${artifact}" > "$2"`,
        "",
      ].join("\n");
      await writeFile(join(home, ".local/bin/qt-test-codex"), stub, { mode: 0o700 });
      // Force-kill only the isolated Runner after it launched its isolated child,
      // before Hub sees the running report. The next process must adopt that child.
      await poll(true);
      const before = await tool("get_worker_start", args);
      expect(before).toMatchObject({ status: "accepted", worker_status: "starting" });
      await poll();
      expect(await tool("get_worker_start", args)).toMatchObject({
        task_id: before.task_id,
        worker_status: "running",
      });
      await deliverMcpEvents(authorized, receiver);
      expect(deliveries).toEqual([]);
      await writeFile(join(home, "done"), "");
      for (let attempt = 0; attempt < 5; attempt++) {
        await poll();
        if ((await tool("get_worker_start", args)).worker_status === "finished") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const result = await tool("get_worker_start", args);
      expect(result).toMatchObject({ task_id: before.task_id, worker_status: "finished" });
      expect(await readFile(join(home, "starts"), "utf8")).toBe("start\n");
      const query = { project_id, task_id: result.task_id };
      expect(await tool("get_task_status", query)).toMatchObject({ ...query, status: "done" });
      expect(await tool("list_task_artifacts", query)).toMatchObject({
        ...query,
        artifacts: [expect.objectContaining({ kind: "doc" })],
      });
      const start = (await call(`starts/${canonical}`)).body;
      expect(start.result).toMatchObject({ summary: "fixture passed" });
      await Promise.all([
        deliverMcpEvents(authorized, receiver),
        deliverMcpEvents(authorized, receiver),
      ]);
      expect(deliveries).toEqual([
        expect.objectContaining({
          name: "task.completed",
          data: { project_id, task_id: result.task_id },
        }),
      ]);
    });
  } finally {
    env.EXTERNAL_START_CLIENTS = undefined;
    await rpc("events/unsubscribe", {
      name: subscription.name,
      arguments: subscription.arguments,
      delivery: { mode: "webhook", url: destination },
    });
  }
}, 45_000);
