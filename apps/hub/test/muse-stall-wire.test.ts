import { createHmac } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL as NodeURL } from "node:url";

import { expect, it, vi } from "vitest";
import { toMuseStatus } from "../../../tools/qt-muse/src/state.js";
import { sha256Hex } from "../src/auth.js";
import { deliverMcpEvents, mcpRpc } from "../src/mcp-events.js";
import { call, env, input, withRunner } from "./runner-fixture.js";
const url = "https://callbacks.example.com/issue5-controlled";
const altUrl = "https://callbacks.example.com/other-subscriber";
const token = "a".repeat(43);
const verifySecret = Buffer.alloc(32, 5);
const deliveries: { eventId: string; name: string; data: unknown }[] = [];
const otherDeliveries: typeof deliveries = [];
const webhook = (async (target, init) => {
  expect([url, altUrl]).toContain(String(target));
  const payload = String(init?.body);
  const headers = new Headers(init?.headers);
  const h = createHmac("sha256", verifySecret)
    .update(`${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${payload}`)
    .digest("base64");
  expect(headers.get("webhook-signature")).toBe(`v1,${h}`);
  const body = JSON.parse(payload);
  if (body.type === "verification") return Response.json({ challenge: body.challenge });
  if (String(target) === altUrl) {
    otherDeliveries.push(body);
    return new Response(null, { status: 204 });
  }
  deliveries.push(body);
  return new Response(null, { status: deliveries.length === 1 ? 503 : 204 });
}) as typeof globalThis.fetch;
it("correlates a hostless Muse stall after renewing before its retry", async () => {
  await env.DB.prepare("UPDATE projects SET repo=NULL WHERE id='quartetto'").run();
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    {
      id: "test-owner",
      token_sha256: await sha256Hex(token),
      projects: ["quartetto"],
      expires_at: new Date(Date.now() + 7200000).toISOString(),
    },
  ]);
  env.MCP_EVENTS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  env.MCP_WEBHOOK_ORIGINS = JSON.stringify([new URL(url).origin]);
  env.MCP_STALLED_EVENTS_ENABLED = "1";
  const subscribe = async (ttlMs: number, target = url) =>
    mcpRpc(
      new Request("https://localhost/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events/subscribe",
          params: {
            name: "task.stalled",
            arguments: { project_id: "quartetto" },
            delivery: {
              mode: "webhook",
              url: target,
              secret: `whsec_${verifySecret.toString("base64")}`,
            },
            cursor: null,
            ttlMs,
          },
        }),
      }),
      env,
      webhook,
    ).then((res) => res.json<{ result?: { id: string; refreshBefore: string } }>());
  const sub = await subscribe(75 * 60_000);
  const intended = sub.result?.id;
  const other = (await subscribe(75 * 60_000, altUrl)).result?.id;
  if (!intended || !other) throw new Error("Missing subscriptions");
  expect(intended).not.toBe(other);
  const emitted: { taskId: string; occurredAt: string }[] = [];
  env.scheduleTaskEvent = (taskId, occurredAt) => {
    emitted.push({ taskId, occurredAt });
  };
  const request_id = "muse-stall-wire";
  await withRunner(
    { ...input, request_id, kind: "muse" },
    async ({ home, conductor, poll, faults }) => {
      faults.muse = true;
      const path = join(home, ".local/bin/qt-muse");
      const observation = join(home, "observation.json");
      await writeFile(
        path,
        `#!/usr/bin/env python3
import json, pathlib, sys
req=json.load(sys.stdin)
op=req["args"][0]
if op in ("submit","lookup"):
    print(json.dumps(dict(state="running",task_url="https://muse.ai/thread/12345678-abcd")))
elif op=="status":
    obs=pathlib.Path(${JSON.stringify(observation)})
    if (obs.parent/"stop-requested").exists():
        print(json.dumps(dict(state="running", busy=False, stop_visible=False, thread_open_items=0)))
    else:
        print(obs.read_text())
elif op=="cancel":
    pathlib.Path(${JSON.stringify(observation)}).with_name("stop-requested").touch()
    print(json.dumps(dict(ok=True, clicked=True)))
elif op=="archive":
    print(json.dumps(dict(archived=True)))
else:
    raise ValueError(op)
`,
        { mode: 0o700 },
      );
      const save = async (panel: "linked" | "unattributed" | "approval") =>
        await writeFile(
          observation,
          JSON.stringify(
            toMuseStatus({
              messages: ["自分:\n\nQT-LEASE: 検証専用"],
              stopVisible: false,
              approvalText: panel === "approval" ? "試験: 実行承認待ち" : null,
              approvalButtonPresent: panel === "approval",
              errorText: null,
              panelStatus: "リンク済み",
              panelState: panel === "unattributed" ? "unknown" : "matched",
              threadOpenItems: panel === "unattributed" ? null : 0,
            }),
          ),
        );
      const count = async () =>
        Number(
          await env.DB.prepare(
            "SELECT count(*) FROM mcp_task_events WHERE event_name='task.stalled'",
          ).first("count(*)"),
        );
      await save("unattributed");
      const start = await conductor("start", {
        project_id: "quartetto",
        agent_id: "muse",
        goal: "ホスト割当なしの観測を検証",
        acceptance: ["結果を報告"],
      });
      expect(start).toMatchObject({ runner_status: "queued", lease: { host_id: null } });
      const task = start.lease;
      const status = async () => (await call(`starts/${start.request_id}`)).body;
      await poll();
      const launch = await status();
      expect(launch).toMatchObject({ status: "running", lease_id: task.id });
      const zero = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        for (const ms of [30_000, 180_000, 630_000]) {
          vi.setSystemTime(zero + ms);
          await poll();
        }
        expect(await count()).toBe(0);
        await save("linked");
        const sample = () =>
          env.DB.prepare(
            "SELECT first_seen,last_seen FROM mcp_task_progress_samples WHERE lease_id=?",
          )
            .bind(launch.lease_id)
            .first();
        // Two serial status reads of 20 s each plus the former 15 s sleep leave a 55 s gap.
        // The clock jumps are controlled; the Runner reports and the Hub samples are real.
        for (const ms of [660_000, 715_000, 770_000]) {
          vi.setSystemTime(zero + ms);
          await poll();
          expect(await sample()).toEqual({ first_seen: zero + ms, last_seen: zero + ms });
          expect(await count()).toBe(0);
        }
        // A real approval card interrupts an otherwise continuous idle observation.
        vi.setSystemTime(zero + 811_000);
        await poll();
        expect(await sample()).toEqual({ first_seen: zero + 770_000, last_seen: zero + 811_000 });
        await save("approval");
        vi.setSystemTime(zero + 852_000);
        await poll();
        expect(await status()).toMatchObject({ lease_id: launch.lease_id, status: "held" });
        expect(await sample()).toBeNull();
        expect(await count()).toBe(0);
        await save("linked");
        // Keep the same lease. None of the time before or during approval is credited.
        for (let i = 0; i <= 15; i++) {
          vi.setSystemTime(zero + 893_000 + i * 41_000);
          await poll();
          if (i === 13) expect(await count()).toBe(0);
        }
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.taskId).toBe(task.task_id);
      } finally {
        vi.useRealTimers();
      }
      const [event] = emitted;
      if (!event) throw new Error("Missing scheduled stall event");
      await deliverMcpEvents(env, webhook, event);
      const [delivery] = deliveries;
      if (!delivery) throw new Error("Missing signed stall delivery");
      expect(delivery).toMatchObject({
        name: "task.stalled",
        data: { project_id: "quartetto", task_id: task.task_id, lease_id: launch.lease_id },
      });
      const read = () =>
        env.DB.prepare(
          "SELECT subscription_id,status,attempts,due_at FROM mcp_event_deliveries WHERE event_id=? AND subscription_id=?",
        )
          .bind(delivery.eventId, intended)
          .first();
      const sql = await readFile(
        new NodeURL("../../../docs/design/stall-correlation.sql", import.meta.url),
        "utf8",
      );
      const correlate = (id: string, subscription = intended) =>
        env.DB.prepare(sql).bind(id, subscription).first();
      expect(otherDeliveries).toEqual([delivery]);
      expect(await correlate(delivery.eventId)).toMatchObject({ accepted: 0, pending: 1 });
      expect(await correlate(delivery.eventId, other)).toMatchObject({ accepted: 1, pending: 0 });
      const pending = await read();
      expect(pending).toMatchObject({
        subscription_id: sub.result?.id,
        status: "pending",
        attempts: 1,
      });
      const refreshed = await subscribe(135 * 60_000);
      expect(refreshed.result?.id).toBe(sub.result?.id);
      expect(Date.parse(refreshed.result?.refreshBefore ?? "")).toBeGreaterThan(
        Date.parse(sub.result?.refreshBefore ?? "") + 40 * 60_000,
      );
      expect(await read()).toEqual(pending);

      // The assigned Runner may close the work before the waiting webhook succeeds.
      const ongoing = await env.DB.prepare(
        "SELECT lease_id FROM mcp_task_progress_samples WHERE lease_id=?",
      )
        .bind(launch.lease_id)
        .first();
      expect(ongoing).not.toBeNull();
      await conductor("cancel", { lease_id: launch.lease_id });
      await poll();
      await poll();
      expect((await call(`leases/${launch.lease_id}`)).body.status).toBe("released");
      expect(
        await env.DB.prepare("SELECT lease_id FROM mcp_task_progress_samples WHERE lease_id=?")
          .bind(launch.lease_id)
          .first(),
      ).toBeNull();
      expect(await correlate(delivery.eventId)).toMatchObject({
        attribution: "matched_muse",
        accepted: 0,
        pending: 1,
        surviving_observed_seconds: null,
      });
      expect(await read()).toEqual(pending);

      // Reassign that same task while the old stall delivery is still waiting for retry.
      // The exact linked thread was already idle; no stop click was needed.
      await expect(access(join(home, "stop-requested"))).rejects.toMatchObject({ code: "ENOENT" });
      await save("unattributed");
      const next = await conductor("start", {
        project_id: "quartetto",
        task_id: task.task_id,
        agent_id: "muse",
        goal: "終了した担当と再割当の通知を区別する",
        acceptance: ["結果を報告"],
      });
      expect(next).toMatchObject({ runner_status: "queued", lease: { task_id: task.task_id } });
      expect(next.lease.id).not.toBe(launch.lease_id);
      await poll();
      expect((await call(`starts/${next.request_id}`)).body).toMatchObject({
        status: "running",
        lease_id: next.lease.id,
      });
      await env.DB.prepare("UPDATE mcp_event_deliveries SET due_at=0 WHERE event_id=?")
        .bind(delivery.eventId)
        .run();
      await Promise.all([
        deliverMcpEvents(env, webhook, event),
        deliverMcpEvents(env, webhook, event),
      ]);
      expect(deliveries).toEqual([delivery, delivery]);
      expect(await read()).toMatchObject({
        subscription_id: sub.result?.id,
        status: "accepted",
        attempts: 2,
      });
      expect(otherDeliveries).toEqual([delivery]);
      expect(await correlate(delivery.eventId)).toMatchObject({
        event_id: delivery.eventId,
        lease_id: launch.lease_id,
        attribution: "matched_muse",
        same_progress_events: 1,
        accepted: 1,
        surviving_observed_seconds: null,
      });
      expect(await correlate("evt_00000000000000000000000000000000")).toBeNull();
      expect(await correlate(delivery.eventId, "sub_unknown")).toBeNull();
      expect((await call(`leases/${next.lease.id}`)).body.status).toBe("active");
      expect((await call(`leases/${launch.lease_id}`)).body.status).toBe("released");
      expect(await count()).toBe(1);
    },
  );
}, 120000);
