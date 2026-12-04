// 計測は50秒ほどかかるため、READ_COST_OUT に出力先を渡したときだけ走らせる
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { SEED_NOW, seedRealistic } from "./read-cost-seed.js";
import { type Recorder, applyMigrations, queryPlan, recordReads } from "./read-cost.js";

const OUT = process.env.READ_COST_OUT;
const TOKEN = "t";
let mf: Miniflare;
let raw: D1Database;
let rec: Recorder;

beforeAll(async () => {
  if (!OUT) return;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(SEED_NOW) });
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "read-cost-profile" },
  });
  raw = await mf.getD1Database("DB");
  await applyMigrations(raw);
  await seedRealistic(raw);
  rec = recordReads(raw);
});

afterAll(async () => {
  vi.useRealTimers();
  await mf?.dispose();
});

describe.skipIf(!OUT)("読み取り行数の計測", () => {
  it("各問い合わせの rows_read と実行計画を書き出す", async () => {
    const app = createApp();
    const env = { DB: rec.db, HUB_TOKEN: TOKEN } as Env;
    const svc = createConsoleService(rec.db);
    const get = async (path: string) => {
      const res = await app.request(path, { headers: { Authorization: `Bearer ${TOKEN}` } }, env);
      return res.json();
    };
    const workload: [string, () => Promise<unknown>][] = [
      ["snapshot", () => svc.snapshot()],
      ["GET /v1/summary", () => get("/v1/summary")],
      ["GET /v1/context", () => get("/v1/context")],
      ["GET /v1/agenda?status=open", () => get("/v1/agenda?status=open")],
      ["GET /v1/agenda", () => get("/v1/agenda")],
      ["GET /v1/tasks", () => get("/v1/tasks")],
      ["GET /v1/tasks?status=open", () => get("/v1/tasks?status=open")],
      ["GET /v1/tasks/t003", () => get("/v1/tasks/t003")],
      ["GET /v1/events?after=4990", () => get("/v1/events?after=4990")],
      ["GET /v1/events?lease_id=l199", () => get("/v1/events?lease_id=l199")],
      ["GET /v1/leases?status=active", () => get("/v1/leases?status=active")],
      ["GET /v1/console/messages?pending=1", () => get("/v1/console/messages?pending=1")],
      ["GET /v1/console/conversation", () => get("/v1/console/conversation")],
      [
        "wake: GET /v1/utterances?classification=instruction",
        () => get("/v1/utterances?classification=instruction"),
      ],
      [
        "wake: GET /v1/utterances?classification=instruction&since",
        () => get("/v1/utterances?classification=instruction&since=2026-12-03T03:00:00.000Z"),
      ],
      [
        "wake: GET /v1/agenda?refs",
        () => get(`/v1/agenda?refs=${["u1960", "u1964", "u1996"].join(",")}`),
      ],
      ["GET /v1/memories", () => get("/v1/memories")],
      ["GET /v1/memory-reviews", () => get("/v1/memory-reviews")],
      ["GET /v1/projects", () => get("/v1/projects")],
      ["GET /v1/executors", () => get("/v1/executors")],
      ["GET /v1/pools", () => get("/v1/pools")],
      ["console task(t003)", () => svc.task("t003")],
      ["console executor(e0)", () => svc.executor("e0")],
      ["console finishedTasks", () => svc.finishedTasks(null)],
      ["console memoryData", () => svc.memoryData()],
    ];
    const report: unknown[] = [];
    const bodies: Record<string, unknown> = {};
    for (const [name, fn] of workload) {
      rec.reset();
      bodies[name] = await fn();
      const statements = [];
      for (const r of rec.records) {
        if (!/^\s*SELECT/i.test(r.sql)) continue;
        statements.push({
          sql: r.sql.replace(/\s+/g, " "),
          rows_read: r.rowsRead,
          plan: await queryPlan(raw, r.sql, r.binds),
        });
      }
      report.push({
        name,
        total: statements.reduce((n, s) => n + s.rows_read, 0),
        statements,
      });
    }
    await mkdir(OUT as string, { recursive: true });
    await writeFile(join(OUT as string, "report.json"), JSON.stringify(report, null, 2));
    await writeFile(join(OUT as string, "bodies.json"), JSON.stringify(bodies, null, 2));
  }, 120_000);
});
