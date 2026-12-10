import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type PowerAction,
  REVIVE_COOLDOWN_MS,
  REVIVE_REQUESTED_EVENT,
  REVIVE_STALE_MS,
  requestConductorPower,
  reviveConductorIfDown,
  reviveResultText,
} from "../src/conductor-power.js";
import { getConductorState, putConductorState } from "../src/console-service.js";
import { wrapD1Database } from "./d1-limit.js";

let mf: Miniflare;
let db: D1Database;

async function applyMigrations(target: D1Database): Promise<void> {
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
  await target.batch(statements.filter((s) => s.length > 0).map((s) => target.prepare(s)));
}

// 記録の時刻は Hub の now() で付くので、比べる時刻も実時刻にそろえる
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

async function setHeartbeat(ms: number | null, usageLimitUntil: string | null = null) {
  await putConductorState(db, {
    state: "idle",
    heartbeat_at: ms === null ? null : iso(ms),
    usage_limit_until: usageLimitUntil,
  });
}

async function setConductorAgent(config: Record<string, unknown>) {
  await db.prepare("DELETE FROM agents WHERE id = 'conductor'").run();
  await db
    .prepare(
      "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('conductor', 'conductor', 'Conductor', NULL, '[]', '[]', NULL, ?, 1, 0, ?, ?)",
    )
    .bind(JSON.stringify(config), iso(NOW), iso(NOW))
    .run();
}

async function replies(): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT text FROM console_replies ORDER BY created_at")
    .all<{ text: string }>();
  return results.map((r) => r.text);
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-revive-test" },
  });
  db = wrapD1Database(await mf.getD1Database("DB"));
  await applyMigrations(db);
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  await db.prepare("DELETE FROM events").run();
  await db.prepare("DELETE FROM console_replies").run();
  await db.prepare("UPDATE conductor_state SET stopped_by_human_at = NULL").run();
  await setConductorAgent({ relay_host: "mac-a" });
});

describe("reviveConductorIfDown", () => {
  it("heartbeat が新しければ頼まない", async () => {
    await setHeartbeat(NOW - REVIVE_STALE_MS + 1000);
    const sent: string[] = [];
    const decision = await reviveConductorIfDown(
      db,
      async (h) => {
        sent.push(h);
        return true;
      },
      NOW,
    );
    expect(decision).toEqual({ requested: false, reason: "alive" });
    expect(sent).toEqual([]);
  });

  it("heartbeat が 5 分以上古ければ relay_host の中継エージェントに頼み、Console に出す", async () => {
    await setHeartbeat(Date.parse("2026-12-08T05:30:00.000Z"));
    const sent: string[] = [];
    const decision = await reviveConductorIfDown(
      db,
      async (h) => {
        sent.push(h);
        return true;
      },
      NOW,
    );
    expect(decision).toEqual({ requested: true, host: "mac-a", sent: true });
    expect(sent).toEqual(["mac-a"]);
    expect(await replies()).toEqual([
      "Conductor が14:30 から止まっているので、mac-a の中継エージェントに起こし直しを頼みました。",
    ]);
  });

  it("10 分以内に頼んでいれば続けて頼まない", async () => {
    await setHeartbeat(NOW - 60 * 60_000);
    const send = async () => true;
    await reviveConductorIfDown(db, send, NOW);
    const again = await reviveConductorIfDown(db, send, NOW + REVIVE_COOLDOWN_MS - 1000);
    expect(again).toEqual({ requested: false, reason: "cooldown" });
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = ?")
      .bind(REVIVE_REQUESTED_EVENT)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it("使用量の上限で止まっている間は頼まない", async () => {
    await setHeartbeat(NOW - 60 * 60_000, iso(NOW + 60 * 60_000));
    const decision = await reviveConductorIfDown(db, async () => true, NOW);
    expect(decision).toEqual({ requested: false, reason: "usage_limit" });
  });

  it("relay_host が無ければ頼まない", async () => {
    await setConductorAgent({});
    await setHeartbeat(NOW - 60 * 60_000);
    const decision = await reviveConductorIfDown(db, async () => true, NOW);
    expect(decision).toEqual({ requested: false, reason: "no_relay_host" });
  });

  it("中継エージェントにつながらなければ、頼めなかったと Console に出す", async () => {
    await setHeartbeat(null);
    const decision = await reviveConductorIfDown(db, async () => false, NOW);
    expect(decision).toEqual({ requested: true, host: "mac-a", sent: false });
    expect(await replies()).toEqual([
      "Conductor が止まっていますが、mac-a の中継エージェントにつながらず起こし直しを頼めませんでした。",
    ]);
  });
});

describe("人間が終了した間", () => {
  it("発言があっても起こし直さない", async () => {
    await setHeartbeat(NOW - 60 * 60_000);
    await db
      .prepare("UPDATE conductor_state SET stopped_by_human_at = ? WHERE id = 'conductor'")
      .bind(iso(NOW - 30 * 60_000))
      .run();
    const decision = await reviveConductorIfDown(db, async () => true, NOW);
    expect(decision).toEqual({ requested: false, reason: "stopped_by_human" });
  });

  it("終了の後の heartbeat が 2 分より後なら、終了中の印を外す", async () => {
    await setHeartbeat(NOW - 60 * 60_000);
    await db
      .prepare("UPDATE conductor_state SET stopped_by_human_at = ? WHERE id = 'conductor'")
      .bind(iso(NOW - 10 * 60_000))
      .run();
    await setHeartbeat(NOW - 9 * 60_000);
    expect((await getConductorState(db))?.stopped_by_human_at).not.toBeNull();
    const after = await putConductorState(db, { state: "idle", heartbeat_at: iso(NOW) });
    expect(after.stopped_by_human_at).toBeNull();
  });
});

describe("requestConductorPower", () => {
  it("終了は印を付けてから中継エージェントに頼む", async () => {
    await setHeartbeat(NOW);
    const calls: [string, PowerAction][] = [];
    const result = await requestConductorPower(db, "stop", async (host, action) => {
      calls.push([host, action]);
      expect((await getConductorState(db))?.stopped_by_human_at).not.toBeNull();
      return true;
    });
    expect(result).toEqual({ ok: true, host: "mac-a" });
    expect(calls).toEqual([["mac-a", "stop"]]);
  });

  it("起動は印を外して中継エージェントに頼む", async () => {
    await setHeartbeat(NOW - 60 * 60_000);
    await db
      .prepare("UPDATE conductor_state SET stopped_by_human_at = ? WHERE id = 'conductor'")
      .bind(iso(NOW - 30 * 60_000))
      .run();
    const calls: PowerAction[] = [];
    const result = await requestConductorPower(db, "start", async (_h, action) => {
      calls.push(action);
      return true;
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["start"]);
    expect((await getConductorState(db))?.stopped_by_human_at).toBeNull();
  });

  it("頼めなければ印を元に戻し、理由を返す", async () => {
    await setHeartbeat(NOW);
    const result = await requestConductorPower(db, "stop", async () => false);
    expect(result).toEqual({
      ok: false,
      error: "終了できませんでした（mac-a の中継エージェントにつながっていません）",
    });
    expect((await getConductorState(db))?.stopped_by_human_at).toBeNull();
  });
});

describe("reviveResultText", () => {
  it("結果の行を箇条書きにする", () => {
    expect(
      reviveResultText("mac-a", {
        ok: true,
        lines: ["org.nixos.quartetto-conductor を読み込み直しました"],
      }),
    ).toBe(
      "mac-a で Conductor を起こし直しました\n- org.nixos.quartetto-conductor を読み込み直しました",
    );
  });
});
