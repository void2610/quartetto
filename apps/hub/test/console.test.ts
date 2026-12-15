import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askAboutText, compareConversationPosition } from "@quartetto/core/pure/console";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { notifySockets, waitOnSocket } from "../src/console-inbox-core.js";
import { ConsoleInbox } from "../src/console-inbox.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { writeRelayAgentStatus } from "../src/relay-status.js";
import { wrapD1Database } from "./d1-limit.js";
import { projectBody } from "./fixtures.js";

const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

async function req(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function applyMigrations(db: D1Database): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  // 本番と同じく、すべてのマイグレーションを番号の順に当てる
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
  await db.batch(statements.filter((s) => s.length > 0).map((s) => db.prepare(s)));
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-console-test" },
  });
  const db = wrapD1Database(await mf.getD1Database("DB"));
  await applyMigrations(db);
  env = { DB: db, HUB_TOKEN: TOKEN };
});

afterAll(async () => {
  await mf.dispose();
});

describe("マイグレーション 0003 (CN-07)", () => {
  it("agenda に options 列があり、console_messages がある", async () => {
    const cols = await env.DB.prepare("PRAGMA table_info(agenda)").all<{ name: string }>();
    expect(cols.results.map((c) => c.name)).toContain("options");
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'console_messages'",
    ).all();
    expect(tables.results).toHaveLength(1);
  });
});

describe("agenda の options (CN-07)", () => {
  it("POST /v1/agenda で options を保存し、GET で配列で返る", async () => {
    const created = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "どちらにしますか",
      options: ["A案", "B案"],
    });
    expect(created.status).toBe(201);
    expect((created.body as { options: string[] }).options).toEqual(["A案", "B案"]);
    const list = await req("/v1/agenda?status=open");
    const items = (list.body as { items: { options: string[] }[] }).items;
    expect(items.some((i) => JSON.stringify(i.options) === JSON.stringify(["A案", "B案"]))).toBe(
      true,
    );
  });
  it("options が無い agenda は空配列で返る", async () => {
    const created = await post("/v1/agenda", { kind: "followup", content: "あとで" });
    expect((created.body as { options: string[] }).options).toEqual([]);
  });
});

describe("判断の選択肢 (CN-29)", () => {
  it("question_to_human で options が無い・1個・5個なら 400 で拒む", async () => {
    for (const options of [undefined, ["だけ"], ["1", "2", "3", "4", "5"]]) {
      const created = await post("/v1/agenda", {
        kind: "question_to_human",
        content: "森の庭：決めてください",
        ...(options ? { options } : {}),
      });
      expect(created.status).toBe(400);
    }
  });
  it("question_to_human で options が2個なら通り、ほかの kind は options 無しで通る", async () => {
    const question = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "森の庭：決めてください",
      options: ["やる", "やらない"],
    });
    expect(question.status).toBe(201);
    // おすすめがある問いは Conductor が決めて進めるので、判断のカードにできない
    const recommended = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "森の庭：決めてください",
      options: ["やる（おすすめ）", "やらない"],
    });
    expect(recommended.status).toBe(400);
    const followup = await post("/v1/agenda", { kind: "followup", content: "あとで" });
    expect(followup.status).toBe(201);
  });
  it("snapshot に今日の Conductor の起こした回数 (submit だけ) が入り、イベントの一覧には出ない", async () => {
    const svc = createConsoleService(env.DB);
    const before = (await svc.snapshot()).conductor_wakes?.today ?? 0;
    for (const route of ["submit", "submit", "context"]) {
      const r = await post("/v1/events", { type: "conductor.wake", payload: { route } });
      expect(r.status).toBe(201);
    }
    const snap = await svc.snapshot();
    expect(snap.conductor_wakes?.today).toBe(before + 2);
    expect(snap.events.some((e) => e.type === "conductor.wake")).toBe(false);
  });
  it("unanswer で answer の伝言が消え、agenda が open に戻る", async () => {
    const svc = createConsoleService(env.DB);
    const created = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "森の庭：どちらにしますか。理由は一つだけです",
      options: ["A案", "B案"],
    });
    const agendaId = (created.body as { id: string }).id;
    await svc.postMessage({ action: "answer", ref: agendaId, text: "A案" });
    await env.DB.prepare("UPDATE agenda SET status = 'done' WHERE id = ?").bind(agendaId).run();
    expect(await svc.unanswer(agendaId)).toEqual({ ok: true });
    const snap = await svc.snapshot();
    const item = snap.agenda.find((a) => a.id === agendaId);
    expect(item?.status).toBe("open");
    expect(snap.conversation.some((c) => c.kind === "message" && c.text === "A案")).toBe(false);
    expect(await svc.unanswer(agendaId)).toEqual({ ok: false });
  });
  it("answer の伝言で agenda が done になり、snapshot の判断待ちから消える (FIX-56)", async () => {
    const svc = createConsoleService(env.DB);
    const created = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "森の庭：進めてよいですか",
      options: ["進める", "止める"],
    });
    const agendaId = (created.body as { id: string }).id;
    const msg = await svc.postMessage({ action: "answer", ref: agendaId, text: "進める" });
    expect(msg.action).toBe("answer");
    // agenda は done で resolved_at が入り、snapshot の agenda (open だけ) から消える
    const row = await env.DB.prepare("SELECT status, resolved_at FROM agenda WHERE id = ?")
      .bind(agendaId)
      .first<{ status: string; resolved_at: string | null }>();
    expect(row?.status).toBe("done");
    expect(row?.resolved_at).not.toBeNull();
    const snap = await svc.snapshot();
    expect(snap.agenda.some((a) => a.id === agendaId)).toBe(false);
    // 伝言は Conductor へ届くよう conversation に残る
    expect(snap.conversation.some((c) => c.kind === "message" && c.text === "進める")).toBe(true);
    const pending = await req("/v1/console/messages?pending=1");
    const items = (pending.body as { items: { id: string }[] }).items;
    expect(items.map((i) => i.id)).toContain(msg.id);
    // unanswer で open に戻り、snapshot にも戻る
    expect(await svc.unanswer(agendaId)).toEqual({ ok: true });
    const back = await env.DB.prepare("SELECT status, resolved_at FROM agenda WHERE id = ?")
      .bind(agendaId)
      .first<{ status: string; resolved_at: string | null }>();
    expect(back?.status).toBe("open");
    expect(back?.resolved_at).toBeNull();
    const snap2 = await svc.snapshot();
    expect(snap2.agenda.some((a) => a.id === agendaId)).toBe(true);
  });
  it("answer でも question_to_human でない agenda は done にしない (FIX-56)", async () => {
    const svc = createConsoleService(env.DB);
    const created = await post("/v1/agenda", { kind: "followup", content: "あとで確認する" });
    const agendaId = (created.body as { id: string }).id;
    await svc.postMessage({ action: "answer", ref: agendaId, text: "メモ" });
    const row = await env.DB.prepare("SELECT status FROM agenda WHERE id = ?")
      .bind(agendaId)
      .first<{ status: string }>();
    expect(row?.status).toBe("open");
  });
});

describe("判断の束の決めたもの (FIX-59)", () => {
  it("snapshot の decided_agenda に、open の最古以降に決めた question だけが resolved_at 順で返る", async () => {
    const svc = createConsoleService(env.DB);
    const seed = async (
      id: string,
      kind: string,
      status: string,
      createdAt: string,
      resolvedAt: string | null,
    ) => {
      await env.DB.prepare(
        "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at, resolved_at) VALUES (?, ?, ?, NULL, NULL, ?, '[]', ?, ?, ?)",
      )
        .bind(id, kind, `森の庭：${id}`, status, createdAt, createdAt, resolvedAt)
        .run();
    };
    // 束の open (最古は 00:00)
    await seed("agd_fix59_open1", "question_to_human", "open", "2026-01-01T00:00:00.000Z", null);
    await seed("agd_fix59_open2", "question_to_human", "open", "2026-01-01T00:10:00.000Z", null);
    // 束の決めたもの (resolved_at 順に dq1 → dq2)
    await seed(
      "agd_fix59_dq2",
      "question_to_human",
      "done",
      "2026-01-01T00:02:00.000Z",
      "2026-01-01T00:20:00.000Z",
    );
    await seed(
      "agd_fix59_dq1",
      "question_to_human",
      "done",
      "2026-01-01T00:01:00.000Z",
      "2026-01-01T00:05:00.000Z",
    );
    // 最古の open より前に決めたものは束に入らない
    await seed(
      "agd_fix59_old",
      "question_to_human",
      "done",
      "2025-12-31T23:00:00.000Z",
      "2025-12-31T23:30:00.000Z",
    );
    // question_to_human でない done は入らない
    await seed(
      "agd_fix59_fu",
      "followup",
      "done",
      "2026-01-01T00:03:00.000Z",
      "2026-01-01T00:15:00.000Z",
    );
    const snap = await svc.snapshot();
    const mine = (snap.decided_agenda ?? []).filter((a) => a.id.startsWith("agd_fix59_"));
    expect(mine.map((a) => a.id)).toEqual(["agd_fix59_dq1", "agd_fix59_dq2"]);
    expect(mine.every((a) => a.status === "done")).toBe(true);
  });
});

describe("確認事項の agendaList (Agenda.dc.html)", () => {
  afterAll(async () => {
    // ほかのテストの数え方へ漏らさない
    await env.DB.prepare(
      "DELETE FROM agenda WHERE id LIKE 'agd_aglist_%' OR id LIKE 'agd_agpage_%' OR id LIKE 'agd_agdone_%'",
    ).run();
  });
  const seed = async (row: {
    id: string;
    kind: string;
    status: string;
    ref?: string | null;
    dueAt?: string | null;
    createdAt: string;
    resolvedAt?: string | null;
    content?: string;
  }) => {
    await env.DB.prepare(
      "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)",
    )
      .bind(
        row.id,
        row.kind,
        row.content ?? `控え：${row.id}`,
        row.ref ?? null,
        row.dueAt ?? null,
        row.status,
        row.createdAt,
        row.createdAt,
        row.resolvedAt ?? null,
      )
      .run();
  };

  it("確認事項を再通知・延期・解除・削除し、古い画面からの変更や判断カードへの操作は拒否する", async () => {
    let notified = 0;
    const svc = createConsoleService(env.DB, {
      notifyInbox: async () => {
        notified++;
      },
    });
    const id = "agd_aglist_manage";
    const createdAt = new Date().toISOString();
    await seed({ id, kind: "waiting_on", status: "open", createdAt });
    const read = async () =>
      env.DB.prepare("SELECT status,updated_at,due_at FROM agenda WHERE id=?")
        .bind(id)
        .first<{ status: string; updated_at: string; due_at: string | null }>();
    const change = { id, updated_at: createdAt };
    await expect(
      svc.changeAgenda({ ...change, action: "remind", at: "invalid" }),
    ).rejects.toThrow();
    await expect(
      svc.changeAgenda({ ...change, action: "remind", at: "2000-01-01T00:00:00.000Z" }),
    ).rejects.toThrow();
    await svc.changeAgenda({ ...change, action: "remind", at: "now" });
    expect((await svc.summary()).agenda.due.some((x) => x.id === id)).toBe(true);
    await expect(
      svc.changeAgenda({ ...change, action: "delete", status: "open" }),
    ).rejects.toThrow();
    const at = new Date(Date.now() + 3600000).toISOString();
    await svc.changeAgenda({
      id,
      updated_at: (await read())?.updated_at ?? "",
      action: "remind",
      at,
    });
    expect((await read())?.due_at).toBe(at);
    expect((await svc.summary()).agenda.due.some((x) => x.id === id)).toBe(false);
    await svc.changeAgenda({ id, updated_at: (await read())?.updated_at ?? "", action: "clear" });
    expect((await read())?.due_at).toBeNull();
    await svc.changeAgenda({
      id,
      updated_at: (await read())?.updated_at ?? "",
      action: "delete",
      status: "open",
    });
    expect((await read())?.status).toBe("dropped");
    const question = "agd_aglist_locked";
    await seed({ id: question, kind: "question_to_human", status: "open", createdAt });
    await expect(
      svc.changeAgenda({ id: question, action: "delete", status: "open", updated_at: createdAt }),
    ).rejects.toThrow();
    await expect(
      svc.changeAgenda({ id: question, action: "remind", at: "now", updated_at: createdAt }),
    ).rejects.toThrow();
    expect(notified).toBe(4);
    await env.DB.prepare("DELETE FROM agenda WHERE id=?").bind(question).run();
  });

  it("完了した確認事項は再通知できず、削除しても完了一覧に残らない", async () => {
    const id = "agd_aglist_done_delete";
    const createdAt = new Date().toISOString();
    await seed({ id, createdAt, kind: "followup", status: "done", resolvedAt: createdAt });
    const svc = createConsoleService(env.DB);
    await expect(
      svc.changeAgenda({ id, updated_at: createdAt, action: "remind", at: "now" }),
    ).rejects.toThrow();
    await svc.changeAgenda({ id, updated_at: createdAt, action: "delete", status: "done" });
    expect((await svc.agendaList({ status: "done" })).items.some((item) => item.id === id)).toBe(
      false,
    );
  });
  // ほかのテストの控えと混ざるので、自分の行がそろうまでページを辿って相対の並びを見る
  const collectMine = async (
    svc: ReturnType<typeof createConsoleService>,
    status: "open" | "done",
    prefix: string,
    want: number,
  ) => {
    const mine: Awaited<ReturnType<typeof svc.agendaList>>["items"] = [];
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20 && mine.length < want; page++) {
      const result = await svc.agendaList({ status, cursor });
      seen.push(...result.items.map((a) => a.id));
      mine.push(...result.items.filter((a) => a.id.startsWith(prefix)));
      cursor = result.next_cursor;
      if (!cursor) break;
    }
    return { mine, seen };
  };

  it("open は判断のカードを含まず、期限が過ぎた→期限つき→期限なしの順で、ref が解決される", async () => {
    const svc = createConsoleService(env.DB);
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_aglist1', NULL, NULL, '控えの関わるタスク', 'open', '', '{}', ?, ?)",
    )
      .bind(iso(now), iso(now))
      .run();
    await env.DB.prepare(
      "INSERT INTO console_messages (id, action, ref, text, created_at) VALUES ('con_aglist1', 'note', NULL, '会話の原文です', ?)",
    )
      .bind(iso(now))
      .run();
    await env.DB.prepare(
      "INSERT INTO utterances (id, session_id, text, classification, created_at, console_message_id) VALUES ('utt_aglist1', 's1', '発言の原文です', 'correction', ?, 'con_aglist1')",
    )
      .bind(iso(now))
      .run();
    // 判断のカードは一番古い期限でも入らない
    await seed({
      id: "agd_aglist_q",
      kind: "question_to_human",
      status: "open",
      dueAt: "2019-01-01T00:00:00.000Z",
      createdAt: iso(now),
    });
    await seed({
      id: "agd_aglist_over2",
      kind: "followup",
      status: "open",
      ref: "tsk_aglist1",
      dueAt: "2020-01-02T00:00:00.000Z",
      createdAt: iso(now),
    });
    await seed({
      id: "agd_aglist_over1",
      kind: "waiting_on",
      status: "open",
      ref: "tsk_missing",
      dueAt: "2020-01-01T00:00:00.000Z",
      createdAt: iso(now),
    });
    await seed({
      id: "agd_aglist_up2",
      kind: "followup",
      status: "open",
      dueAt: iso(now + 2 * 24 * 60 * 60_000),
      createdAt: iso(now),
    });
    await seed({
      id: "agd_aglist_up1",
      kind: "followup",
      status: "open",
      ref: "con_aglist1",
      dueAt: iso(now + 24 * 60 * 60_000),
      createdAt: iso(now),
    });
    await seed({
      id: "agd_aglist_none_old",
      kind: "followup",
      status: "open",
      createdAt: iso(now - 60 * 60_000),
    });
    await seed({
      id: "agd_aglist_none_new",
      kind: "rule_candidate",
      status: "open",
      ref: "utt_aglist1",
      createdAt: iso(now),
      content: "直してほしい（要約: 要約の文）",
    });
    const { mine, seen } = await collectMine(svc, "open", "agd_aglist_", 6);
    expect(seen).not.toContain("agd_aglist_q");
    expect(mine.map((a) => a.id)).toEqual([
      "agd_aglist_over1",
      "agd_aglist_over2",
      "agd_aglist_up1",
      "agd_aglist_up2",
      "agd_aglist_none_new",
      "agd_aglist_none_old",
    ]);
    const byId = new Map(mine.map((a) => [a.id, a]));
    expect(byId.get("agd_aglist_over2")?.ref_title).toBe("控えの関わるタスク");
    expect(byId.get("agd_aglist_over1")?.ref_title).toBeNull();
    expect(byId.get("agd_aglist_up1")?.ref_text).toBe("会話の原文です");
    expect(byId.get("agd_aglist_up1")?.ref_message_id).toBe("con_aglist1");
    // rule_candidate は本文の要約でなく、ref の発言の原文が返る
    expect(byId.get("agd_aglist_none_new")?.ref_text).toBe("発言の原文です");
    expect(byId.get("agd_aglist_none_new")?.ref_message_id).toBe("con_aglist1");
    // snapshot の件数は判断のカード以外の open の数
    const snap = await svc.snapshot();
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM agenda WHERE status = 'open' AND kind != 'question_to_human'",
    ).first<{ n: number }>();
    expect(snap.agenda_open_count).toBe(count?.n);
  });

  it("open は30件で切れて、next_cursor で続きが引ける", async () => {
    const svc = createConsoleService(env.DB);
    for (let i = 0; i < 35; i++) {
      await seed({
        id: `agd_agpage_${String(i).padStart(2, "0")}`,
        kind: "followup",
        status: "open",
        dueAt: new Date(Date.UTC(2018, 0, 1 + i)).toISOString(),
        createdAt: "2018-01-01T00:00:00.000Z",
      });
    }
    const first = await svc.agendaList({ status: "open" });
    expect(first.items).toHaveLength(30);
    expect(first.items.map((a) => a.id)).toEqual(
      Array.from({ length: 30 }, (_, i) => `agd_agpage_${String(i).padStart(2, "0")}`),
    );
    expect(first.next_cursor).toBeTruthy();
    const second = await svc.agendaList({ status: "open", cursor: first.next_cursor });
    expect(second.items.slice(0, 5).map((a) => a.id)).toEqual([
      "agd_agpage_30",
      "agd_agpage_31",
      "agd_agpage_32",
      "agd_agpage_33",
      "agd_agpage_34",
    ]);
  });

  it("done は直近7日だけで、resolved_at の新しい順。判断のカードは含まない", async () => {
    const svc = createConsoleService(env.DB);
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await seed({
      id: "agd_agdone_q",
      kind: "question_to_human",
      status: "done",
      createdAt: iso(now - 60 * 60_000),
      resolvedAt: iso(now - 30 * 60_000),
    });
    await seed({
      id: "agd_agdone_old",
      kind: "followup",
      status: "done",
      createdAt: iso(now - 9 * 24 * 60 * 60_000),
      resolvedAt: iso(now - 8 * 24 * 60 * 60_000),
    });
    await seed({
      id: "agd_agdone_2",
      kind: "waiting_on",
      status: "done",
      createdAt: iso(now - 3 * 24 * 60 * 60_000),
      resolvedAt: iso(now - 2 * 24 * 60 * 60_000),
    });
    await seed({
      id: "agd_agdone_1",
      kind: "rule_candidate",
      status: "done",
      ref: "utt_missing",
      createdAt: iso(now - 2 * 60 * 60_000),
      resolvedAt: iso(now - 60 * 60_000),
    });
    const { mine, seen } = await collectMine(svc, "done", "agd_agdone_", 2);
    expect(mine.map((a) => a.id)).toEqual(["agd_agdone_1", "agd_agdone_2"]);
    expect(seen).not.toContain("agd_agdone_q");
    expect(seen).not.toContain("agd_agdone_old");
    expect(mine[0]?.ref_text).toBeNull();
    expect(mine[0]?.ref_message_id).toBeNull();
  });
});

describe("プロジェクトの目印と表示名 (FIX-58)", () => {
  afterAll(async () => {
    // ほかのテストの projects の数え方へ漏らさない
    await env.DB.prepare("DELETE FROM projects WHERE id = 'fix58-proj'").run();
  });
  it("emoji と display_name が保存され、snapshot に出て、id と repo は変わらない", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('fix58-proj', 'fix58-proj', 'sample-team/fix58', '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    expect(
      await svc.updateProjectLabel("fix58-proj", { emoji: "🧪", display_name: "粒子培養" }),
    ).toEqual({ ok: true });
    const snap = await svc.snapshot();
    const project = snap.projects.find((p) => p.id === "fix58-proj");
    expect(project?.emoji).toBe("🧪");
    expect(project?.display_name).toBe("粒子培養");
    expect(project?.id).toBe("fix58-proj");
    expect(project?.repo).toBe("sample-team/fix58");
    // 空に戻せる
    expect(await svc.updateProjectLabel("fix58-proj", { emoji: null, display_name: "" })).toEqual({
      ok: true,
    });
    const snap2 = await svc.snapshot();
    const cleared = snap2.projects.find((p) => p.id === "fix58-proj");
    expect(cleared?.emoji).toBeNull();
    expect(cleared?.display_name).toBeNull();
    // 無いプロジェクトは ok: false
    expect(await svc.updateProjectLabel("no-such", { emoji: "🌱", display_name: null })).toEqual({
      ok: false,
    });
  });
  it("絵文字2つと41字の表示名は拒む", async () => {
    const svc = createConsoleService(env.DB);
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: "🧪🌱", display_name: null }),
    ).rejects.toThrow("絵文字1つ");
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: null, display_name: "あ".repeat(41) }),
    ).rejects.toThrow("40字");
    // ZWJ でつながる絵文字は1つとして通る
    await expect(
      svc.updateProjectLabel("fix58-proj", { emoji: "👨‍💻", display_name: "あ".repeat(40) }),
    ).resolves.toEqual({ ok: true });
  });
});

describe("Console RPC の読み書き (CN-05, CN-06)", () => {
  it("postMessage で伝言を足し、snapshot に summary / agenda / tasks が入る", async () => {
    const svc = createConsoleService(env.DB);
    const task = await post("/v1/tasks", {
      project_id: null,
      title: "Console確認用",
      data: {
        waiting_on: "human",
        summary: "様子を見るか決めてください",
        human_action: "実機で様子を見る",
        why_human: "実機の音は人が耳で聞くしかない",
        human_where: "browser",
      },
    });
    expect(task.status).toBe(201);
    const msg = await svc.postMessage({ action: "note", text: "様子を見ています" });
    expect(msg.id).toMatch(/^con_[0-9a-f]{16}$/);
    expect(msg.picked_at).toBeNull();
    const snap = await svc.snapshot();
    expect(snap.tasks.some((t) => t.title === "Console確認用")).toBe(true);
    expect(snap.agenda.some((a) => a.kind === "question_to_human" && a.options.length === 2)).toBe(
      true,
    );
    expect(snap.summary.tasks_by_status.waiting).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(snap.events)).toBe(true);
    expect(Array.isArray(snap.leases)).toBe(true);
    expect(Array.isArray(snap.prs)).toBe(true);
  });
  it("「詳しく聞く」の note は ref と問いを保ち、agenda は open のまま、会話に出る", async () => {
    const svc = createConsoleService(env.DB);
    const snap0 = await svc.snapshot();
    const card = snap0.agenda.find((a) => a.kind === "question_to_human" && a.status === "open");
    expect(card).toBeTruthy();
    const text = "このカードについて詳しく教えてください：デプロイしてよいですか。";
    const msg = await svc.postMessage({ action: "note", ref: card?.id, text });
    expect(msg.ref).toBe(card?.id);
    expect(msg.text).toBe(text);
    const snap = await svc.snapshot();
    expect(snap.agenda.find((a) => a.id === card?.id)?.status).toBe("open");
    expect(
      snap.conversation.some(
        (i) => i.kind === "message" && i.id === msg.id && i.ref === card?.id && i.text === text,
      ),
    ).toBe(true);
  });
  it("searchTasks は題名の部分一致で探し、空の語では何も返さない (検索のパレット)", async () => {
    const svc = createConsoleService(env.DB);
    await post("/v1/tasks", {
      project_id: null,
      title: "検索で見つける作業",
    });
    const found = await svc.searchTasks("見つける");
    expect(found.some((t) => t.title === "検索で見つける作業")).toBe(true);
    expect(await svc.searchTasks("存在しない語")).toEqual([]);
    expect(await svc.searchTasks("  ")).toEqual([]);
  });
  it("不正な伝言は validation_failed (zod) で弾く", async () => {
    const svc = createConsoleService(env.DB);
    await expect(svc.postMessage({ action: "note" } as never)).rejects.toBeTruthy();
    await expect(svc.postMessage({ action: "explode", ref: "x" } as never)).rejects.toBeTruthy();
  });
});

describe("返信・完了にするでボールを Conductor へ移す", () => {
  const waitingTask = async (title: string) => {
    const res = await post("/v1/tasks", {
      title,
      data: {
        waiting_on: "human",
        summary: "要約",
        human_action: "実機で音を聞いてください",
        why_human: "実機の音は人が耳で聞くしかない",
        human_where: "browser",
      },
    });
    return (res.body as { id: string }).id;
  };
  const dataOf = async (svc: ReturnType<typeof createConsoleService>, id: string) =>
    (await svc.snapshot()).tasks.find((t) => t.id === id)?.data;

  it("タスクへの返信 (note) で waiting_on が conductor になり、完了にする (go) では human_done で完了して判断待ちから消える", async () => {
    const svc = createConsoleService(env.DB);
    const noted = await waitingTask("返信で移る");
    const gone = await waitingTask("完了で移る");
    await svc.postMessage({ action: "note", ref: noted, text: "聞きました。音は出ます" });
    await svc.postMessage({ action: "go", ref: gone, text: "完了にする" });
    const data = await dataOf(svc, noted);
    expect(data?.waiting_on).toBe("conductor");
    expect(data?.human_action).toBeUndefined();
    expect(data?.summary).toBe("要約");
    // 完了したタスクは snapshot の未完了の一覧から消える
    expect(await dataOf(svc, gone)).toBeUndefined();
    const task = await req(`/v1/tasks/${gone}`);
    expect((task.body as { status: string }).status).toBe("done");
  });

  it("「詳しく聞く」の伝言ではボールを移さない", async () => {
    const svc = createConsoleService(env.DB);
    const id = await waitingTask("詳しく聞くだけ");
    await svc.postMessage({ action: "note", ref: id, text: askAboutText("要約") });
    expect((await dataOf(svc, id))?.waiting_on).toBe("human");
  });
});

describe("Conductor 用の伝言 API と pick (CN-07, CN-08)", () => {
  it("pending 一覧に出て、pick は1回だけ効き、2回目は 409", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "go", ref: "tsk_0123456789abcdef" });
    const pending = await req("/v1/console/messages?pending=1");
    const items = (pending.body as { items: { id: string }[] }).items;
    expect(items.map((i) => i.id)).toContain(msg.id);

    const first = await post(`/v1/console/messages/${msg.id}/pick`, {});
    expect(first.status).toBe(200);
    expect((first.body as { picked_at: string | null }).picked_at).not.toBeNull();

    const second = await post(`/v1/console/messages/${msg.id}/pick`, {});
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("already_exists");

    const after = await req("/v1/console/messages?pending=1");
    expect((after.body as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(
      msg.id,
    );
  });
  it("無い伝言の pick は 404", async () => {
    const res = await post("/v1/console/messages/con_0000000000000000/pick", {});
    expect(res.status).toBe(404);
  });
  it("delivered で delivered_at が入り snapshot の会話に出て、冪等で、failed は届いた伝言に付かない", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "note", text: "配達の確認" });
    expect(msg.delivered_at).toBeNull();
    expect(msg.delivery_failed_at).toBeNull();
    const cols = await env.DB.prepare("PRAGMA table_info(console_messages)").all<{
      name: string;
    }>();
    expect(cols.results.map((c) => c.name)).toContain("delivered_at");
    expect(cols.results.map((c) => c.name)).toContain("delivery_failed_at");
    const first = await post(`/v1/console/messages/${msg.id}/delivered`, {});
    expect(first.status).toBe(200);
    const deliveredAt = (first.body as { delivered_at: string | null }).delivered_at;
    expect(deliveredAt).not.toBeNull();
    const again = await post(`/v1/console/messages/${msg.id}/delivered`, {});
    expect((again.body as { delivered_at: string | null }).delivered_at).toBe(deliveredAt);
    const snap = await svc.snapshot();
    const item = snap.conversation.find((i) => i.id === msg.id);
    expect(item?.delivered_at).toBe(deliveredAt);
    const failed = await post(`/v1/console/messages/${msg.id}/delivery-failed`, {});
    expect((failed.body as { delivery_failed_at: string | null }).delivery_failed_at).toBeNull();
    const missing = await post("/v1/console/messages/con_0000000000000000/delivered", {});
    expect(missing.status).toBe(404);
  });
  it("delivery-failed で delivery_failed_at が入り snapshot の会話に出る", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "note", text: "届かない伝言" });
    const res = await post(`/v1/console/messages/${msg.id}/delivery-failed`, {});
    expect(res.status).toBe(200);
    expect((res.body as { delivery_failed_at: string | null }).delivery_failed_at).not.toBeNull();
    const snap = await svc.snapshot();
    expect(snap.conversation.find((i) => i.id === msg.id)?.delivery_failed_at).not.toBeNull();
  });
  it("認証が無ければ 401", async () => {
    const res = await app.request("/v1/console/messages?pending=1", {}, env);
    expect(res.status).toBe(401);
  });
});

// --- FIX-39 (CN-12〜CN-18) ---

/** ConsoleInbox の WebSocket の代役。Worker 側と DO 側の2端を1つで兼ねる */
class FakeSocket {
  private readonly listeners = new Map<string, (() => void)[]>();
  readonly sent: string[] = [];
  closed = false;
  accept(): void {}
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(message: string): void {
    if (this.closed) throw new Error("closed");
    this.sent.push(message);
    for (const l of this.listeners.get("message") ?? []) l();
  }
  close(): void {
    this.closed = true;
  }
}

/** ConsoleInbox (Durable Object) の代役。実物と同じ fetch 契約で notifySockets を叩く */
class FakeConsoleInbox {
  readonly sockets: FakeSocket[] = [];
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/notify")) {
      const open = this.sockets.filter((ws) => !ws.closed);
      return Response.json({ ok: true, woke: notifySockets(open) });
    }
    if (url.pathname.endsWith("/socket")) {
      const ws = new FakeSocket();
      this.sockets.push(ws);
      // Node の Response は 101 を作れないので、webSocket を持つ形だけを返す
      return { status: 101, ok: false, webSocket: ws } as unknown as Response;
    }
    return new Response("not found", { status: 404 });
  }
}

const fakeInbox = new FakeConsoleInbox();
function useFakeInbox(): void {
  env = {
    ...env,
    CONSOLE_INBOX: {
      getByName: () => fakeInbox,
    } as unknown as DurableObjectNamespace,
  };
}

describe("マイグレーション 0004 (CN-18)", () => {
  it("console_messages.source と console_replies と conductor_state がある", async () => {
    const cols = await env.DB.prepare("PRAGMA table_info(console_messages)").all<{
      name: string;
    }>();
    expect(cols.results.map((c) => c.name)).toContain("source");
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('console_replies', 'conductor_state')",
    ).all<{ name: string }>();
    expect(tables.results.map((t) => t.name).sort()).toEqual([
      "conductor_state",
      "console_replies",
    ]);
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "note", text: "source の確認" });
    expect(msg.source).toBe("console");
  });
});

describe("待ち受け (CN-12)", () => {
  it("伝言の投稿で待ちが解けて、その伝言が返る", async () => {
    useFakeInbox();
    // 前のテストの未読を全部 pick して、待ちが張られる状態にする
    const pendingBefore = await req("/v1/console/messages?pending=1");
    for (const item of (pendingBefore.body as { items: { id: string }[] }).items) {
      await post(`/v1/console/messages/${item.id}/pick`, {});
    }
    const svc = createConsoleService(env.DB, {
      notifyInbox: async () => {
        await fakeInbox.fetch(new Request("https://inbox/notify", { method: "POST" }));
      },
    });
    const waiting = req("/v1/console/messages/wait?timeout_s=5");
    // 待ちが張られてから投稿する
    await new Promise((r) => setTimeout(r, 50));
    const msg = await svc.postMessage({ action: "note", text: "起きてください" });
    const res = await waiting;
    expect(res.status).toBe(200);
    const items = (res.body as { items: { id: string; text: string }[] }).items;
    expect(items.map((i) => i.id)).toContain(msg.id);
  });
  it("時間切れなら空の items が返る", async () => {
    useFakeInbox();
    // 前のテストの未読を全部 pick して空にする
    const pending = await req("/v1/console/messages?pending=1");
    for (const item of (pending.body as { items: { id: string }[] }).items) {
      await post(`/v1/console/messages/${item.id}/pick`, {});
    }
    const started = Date.now();
    const res = await req("/v1/console/messages/wait?timeout_s=1");
    expect(res.status).toBe(200);
    expect((res.body as { items: unknown[] }).items).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
  it("ConsoleInbox が断っても、すぐ返さず時間いっぱい待つ", async () => {
    env = {
      ...env,
      CONSOLE_INBOX: {
        getByName: () => ({
          fetch: async () => {
            throw new Error("Exceeded allowed volume of requests in Durable Objects free tier.");
          },
        }),
      } as unknown as DurableObjectNamespace,
    };
    const pending = await req("/v1/console/messages?pending=1");
    for (const item of (pending.body as { items: { id: string }[] }).items) {
      await post(`/v1/console/messages/${item.id}/pick`, {});
    }
    const started = Date.now();
    const res = await req("/v1/console/messages/wait?timeout_s=1");
    expect(res.status).toBe(200);
    expect((res.body as { items: unknown[] }).items).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
  it("timeout_s が範囲外なら 400", async () => {
    const res = await req("/v1/console/messages/wait?timeout_s=99");
    expect(res.status).toBe(400);
  });
  it("未読があれば待たずにすぐ返る", async () => {
    useFakeInbox();
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "note", text: "先に届いていた伝言" });
    const res = await req("/v1/console/messages/wait?timeout_s=5");
    expect((res.body as { items: { id: string }[] }).items.map((i) => i.id)).toContain(msg.id);
    await post(`/v1/console/messages/${msg.id}/pick`, {});
  });
  it("長命の接続は閉じられず、notify が届き、delivered が記録される", async () => {
    useFakeInbox();
    const before = fakeInbox.sockets.length;
    const res = await app.request(
      "/v1/console/messages/socket",
      { headers: { Authorization: `Bearer ${TOKEN}`, Upgrade: "websocket" } },
      env,
    );
    expect(res.status).toBe(101);
    const kept = fakeInbox.sockets[before] as FakeSocket;
    expect(kept).toBeDefined();
    // 認証が無ければ接続口へは届かない
    const unauthorized = await app.request(
      "/v1/console/messages/socket",
      { headers: { Upgrade: "websocket" } },
      env,
    );
    expect(unauthorized.status).toBe(401);
    expect(fakeInbox.sockets).toHaveLength(before + 1);
    // 伝言の投稿で notify が保った接続に届き、接続は閉じない
    const svc = createConsoleService(env.DB, {
      notifyInbox: async () => {
        await fakeInbox.fetch(new Request("https://inbox/notify", { method: "POST" }));
      },
    });
    const msg = await svc.postMessage({ action: "note", text: "長命の接続へ" });
    expect(kept.sent).toContain("notify");
    expect(kept.closed).toBe(false);
    // delivered の記録は今までどおりで、その知らせも同じ接続に届く
    const sentBefore = kept.sent.length;
    const delivered = await post(`/v1/console/messages/${msg.id}/delivered`, {});
    expect(delivered.status).toBe(200);
    expect((delivered.body as { delivered_at: string | null }).delivered_at).not.toBeNull();
    expect(kept.sent.length).toBeGreaterThan(sentBefore);
    expect(kept.closed).toBe(false);
    await post(`/v1/console/messages/${msg.id}/pick`, {});
  });
  it("ConsoleInbox は acceptWebSocket で受け、ping/pong の自動応答を設定する", async () => {
    const accepted: unknown[] = [];
    const view = new FakeSocket();
    const acceptedTags: string[][] = [];
    const autoResponses: { request: string; response: string }[] = [];
    const server = new FakeSocket();
    const client = new FakeSocket();
    const globals = globalThis as Record<string, unknown>;
    const originalPair = globals.WebSocketPair;
    const originalRequestResponsePair = globals.WebSocketRequestResponsePair;
    const originalResponse = globals.Response;
    class FakePair {
      0 = client;
      1 = server;
    }
    class FakeRequestResponsePair {
      constructor(
        readonly request: string,
        readonly response: string,
      ) {}
    }
    class FakeResponse {
      readonly status: number;
      readonly webSocket: unknown;
      constructor(_body: unknown, init?: { status?: number; webSocket?: unknown }) {
        this.status = init?.status ?? 200;
        this.webSocket = init?.webSocket;
      }
      static json(body: unknown, init?: { status?: number }): FakeResponse {
        void body;
        return new FakeResponse(null, init);
      }
    }
    globals.WebSocketPair = FakePair;
    globals.WebSocketRequestResponsePair = FakeRequestResponsePair;
    globals.Response = FakeResponse;
    try {
      const inbox = new ConsoleInbox(
        {
          acceptWebSocket: (ws: WebSocket, tags: string[] = []) => {
            accepted.push(ws);
            acceptedTags.push(tags);
          },
          getWebSockets: (tag) =>
            (tag === "view" ? [view] : [server, view]) as unknown as WebSocket[],
          setWebSocketAutoResponse: (pair: WebSocketRequestResponsePair) => {
            autoResponses.push(pair);
          },
        },
        env,
      );
      expect(autoResponses).toEqual([{ request: "ping", response: "pong" }]);
      const res = (await inbox.fetch(
        new Request("https://console-inbox/socket", { headers: { Upgrade: "websocket" } }),
      )) as unknown as FakeResponse;
      expect(res.status).toBe(101);
      expect(res.webSocket).toBe(client);
      expect(accepted).toEqual([server]);
      await inbox.fetch(
        new Request("https://console-inbox/socket?view", { headers: { Upgrade: "websocket" } }),
      );
      expect(acceptedTags).toEqual([[], ["view"]]);
      await inbox.fetch(new Request("https://console-inbox/notify-view", { method: "POST" }));
      expect(view.sent).toEqual(["notify"]);
      expect(server.sent).toEqual([]);
      // notify は保った接続へ届き、DO 側から閉じない
      await inbox.fetch(new Request("https://console-inbox/notify", { method: "POST" }));
      expect(server.sent).toEqual(["notify"]);
      expect(view.sent).toEqual(["notify", "notify"]);
      expect(server.closed).toBe(false);
    } finally {
      globals.WebSocketPair = originalPair;
      globals.WebSocketRequestResponsePair = originalRequestResponsePair;
      globals.Response = originalResponse;
    }
  });
});

describe("FIX-42: projects / agents / pools / task(id) / agent(id) (CN-23)", () => {
  const put = (path: string, body: unknown) =>
    req(path, { method: "PUT", body: JSON.stringify(body) });
  it("projects は active だけ、agents はつながりつき、pools は使用数つきで返る", async () => {
    expect(
      (await put("/v1/projects/demo42", projectBody("Demo42", "sample-team/demo42"))).status,
    ).toBe(200);
    expect(
      (
        await put(
          "/v1/projects/archived42",
          projectBody("Archived42", null, { status: "archived" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/pools/pool42", {
          capacity: 2,
          paused_until: null,
          description: "テスト用",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/agents/m42", {
          kind: "claude",
          name: "Mac42",
          pool_id: "pool42",
          needs: ["tool:claude"],
          abilities: ["coding"],
          max_concurrency: 3,
          config: {},
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    for (const [id, name, ssh] of [
      ["m42", "Mac42", "m42"],
      ["cloud42", "Cloud42", null],
      ["w42", "W42", "ssh://u@w42:2222"],
    ] as const) {
      expect(
        (
          await put(`/v1/hosts/${id}`, {
            name,
            start: ssh ? "relay" : "container",
            max_concurrency: null,
            one_lease_per_project: true,
            access_policy: null,
            config: ssh
              ? { ssh_host: ssh, platform: "darwin", repo_root: "~/src" }
              : { environment_id: "env_x" },
            enabled: true,
            sort_order: 10,
          })
        ).status,
      ).toBe(200);
    }

    // つながりは D1 の relay_agent_status から読む (RelayHub は呼ばない)
    await writeRelayAgentStatus(env.DB, "m42", true);
    await writeRelayAgentStatus(env.DB, "w42", true);
    const svc = createConsoleService(env.DB);
    const projects = await svc.projects();
    expect(projects.map((p) => p.id)).toContain("demo42");
    expect(projects.map((p) => p.id)).not.toContain("archived42");
    const hosts = await svc.hosts();
    const m42 = hosts.find((e) => e.id === "m42");
    expect(m42?.config.ssh_host).toBe("m42");
    expect(m42?.connected).toBe(true);
    expect((await svc.agents()).find((e) => e.id === "m42")?.max_concurrency).toBe(3);
    expect(m42?.enabled).toBe(true);
    expect(hosts.find((e) => e.id === "cloud42")?.connected).toBeNull();
    expect(hosts.find((e) => e.id === "w42")?.connected).toBe(true);
    await writeRelayAgentStatus(env.DB, "m42", false);
    expect((await svc.hosts()).find((e) => e.id === "m42")?.connected).toBe(false);
    const pools = await svc.pools();
    expect(pools.find((p) => p.id === "pool42")).toMatchObject({ capacity: 2, active: 0 });
    const snap = await svc.snapshot();
    expect(snap.projects.map((p) => p.id)).toContain("demo42");
    expect(snap.hosts?.map((e) => e.id)).toContain("m42");
    expect(snap.pools.map((p) => p.id)).toContain("pool42");
  });
  it("task(id) は notes・lease とエージェント・最新の worker.status・artifact・直近のイベントを出す", async () => {
    const created = await post("/v1/tasks", {
      project_id: "demo42",
      title: "詳細確認用",
      notes: "1行目\n2行目",
    });
    expect(created.status).toBe(201);
    const taskId = (created.body as { id: string }).id;
    const ts = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES (?, ?, ?, ?, 'active', '{}', ?, ?)",
    )
      .bind("lse_4242424242424242", "m42", "demo42", taskId, ts, ts)
      .run();
    await env.DB.prepare("UPDATE leases SET activity_text = ?, last_activity_at = ? WHERE id = ?")
      .bind("画面を撮っています", ts, "lse_4242424242424242")
      .run();
    await env.DB.prepare(
      "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, 'worker.status', ?, ?)",
    )
      .bind(taskId, "lse_4242424242424242", JSON.stringify({ state: "working" }), ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, 'pr', 'sample-team/demo42#7', 'approved', '{}', ?, ?)",
    )
      .bind("art_4242424242424242", taskId, "lse_4242424242424242", ts, ts)
      .run();
    const svc = createConsoleService(env.DB);
    const detail = await svc.task(taskId);
    expect(detail.task.notes).toBe("1行目\n2行目");
    expect(detail.leases).toHaveLength(1);
    expect(detail.leases[0]?.agent_id).toBe("m42");
    expect(detail.leases[0]?.latest_worker_status).toBe("working");
    expect(detail.leases[0]?.latest_worker_status_at).toBe(ts);
    // 返事を待って手を止めた報告は、Console の作業カードに完了ではなく返事待ちとして出す
    await env.DB.prepare(
      "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, 'worker.status', ?, ?)",
    )
      .bind(
        taskId,
        "lse_4242424242424242",
        JSON.stringify({ state: "finished", report_status: "needs_input" }),
        ts,
      )
      .run();
    const waiting = await svc.task(taskId);
    expect(waiting.leases[0]?.latest_worker_status).toBe("needs_input");
    expect(detail.leases[0]?.activity_text).toBe("画面を撮っています");
    expect(detail.leases[0]?.last_activity_at).toBe(ts);
    // snapshot (稼働中の一覧・エージェント) にも同じ activity が出る
    const snap = await svc.snapshot();
    const snapLease = snap.leases.find((l) => l.id === "lse_4242424242424242");
    expect(snapLease?.activity_text).toBe("画面を撮っています");
    expect(snapLease?.last_activity_at).toBe(ts);
    expect(detail.artifacts.map((a) => a.ref)).toContain("sample-team/demo42#7");
    expect(detail.events.map((e) => e.type)).toContain("worker.status");
    await expect(svc.task("tsk_0000000000000000")).rejects.toBeTruthy();

    // 別のタスクの lease の続きで作った PR は、成果物の lease_id でそのタスクの担当にも出る
    const other = await post("/v1/tasks", { project_id: "demo42", title: "続きで作った側" });
    const otherId = (other.body as { id: string }).id;
    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, 'pr', 'sample-team/demo42#8', 'open', '{}', ?, ?)",
    )
      .bind("art_4343434343434343", otherId, "lse_4242424242424242", ts, ts)
      .run();
    const otherDetail = await svc.task(otherId);
    expect(otherDetail.leases.map((l) => l.id)).toEqual(["lse_4242424242424242"]);

    const exDetail = await svc.agent("m42");
    expect(exDetail.agent.id).toBe("m42");
    expect(exDetail.leases.map((l) => l.id)).toContain("lse_4242424242424242");
    expect(exDetail.events.map((e) => e.type)).toContain("worker.status");
    await expect(svc.agent("no-such")).rejects.toBeTruthy();
  });
});

describe("作業パネルのレビュー待ちに渡す PR", () => {
  it("開いている PR をすべて、題・URL・下書き・CI 付きで渡し、マージ済み・閉じたものは渡さない", async () => {
    const ts = new Date().toISOString();
    const insert = (id: string, ref: string, state: string, data: Record<string, unknown>) =>
      env.DB.prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'pr', ?, ?, ?, ?, ?)",
      )
        .bind(id, ref, state, JSON.stringify(data), ts, ts)
        .run();
    await insert("art_7070707070707001", "sample-team/review#1", "open", {
      title: "下書きの PR",
      url: "https://github.com/sample-team/review/pull/1",
      body: "本文は渡さない",
      draft: true,
      ci: "pending",
    });
    await insert("art_7070707070707002", "sample-team/review#2", "merged", { title: "済んだ PR" });
    await insert("art_7070707070707003", "sample-team/review#3", "closed", { title: "閉じた PR" });
    const prs = await createConsoleService(env.DB).prs();
    const open = prs.find((p) => p.ref === "sample-team/review#1");
    expect(open).toMatchObject({
      title: "下書きの PR",
      url: "https://github.com/sample-team/review/pull/1",
      draft: true,
      ci: "pending",
    });
    expect(open && "body" in open).toBe(false);
    expect(
      prs.some((p) => p.ref === "sample-team/review#2" || p.ref === "sample-team/review#3"),
    ).toBe(false);
  });
});

describe("返事と様子と chat 発言 (CN-13, CN-15, CN-16, CN-18)", () => {
  it("POST /v1/console/replies で返事が足され、snapshot の conversation と conductor に出る", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "note", text: "様子はどうですか" });
    const reply = await req("/v1/console/replies", {
      method: "POST",
      body: JSON.stringify({ text: "順調です", in_reply_to: msg.id, turn_id: "turn-1" }),
    });
    expect(reply.status).toBe(201);
    const replyBody = reply.body as { id: string; in_reply_to: string };
    expect(replyBody.id).toMatch(/^cor_[0-9a-f]{16}$/);
    expect(replyBody.in_reply_to).toBe(msg.id);

    const put = await req("/v1/console/conductor", {
      method: "PUT",
      body: JSON.stringify({
        state: "idle",
        session_id: "session-1",
        turn_completed_at: "2026-11-29T03:00:00.000Z",
        heartbeat_at: "2026-11-29T03:00:00.000Z",
      }),
    });
    expect(put.status).toBe(200);
    expect((put.body as { state: string }).state).toBe("idle");

    const snap = await svc.snapshot();
    expect(snap.conductor?.session_id).toBe("session-1");
    const kinds = snap.conversation.map((i) => `${i.kind}:${i.id}`);
    expect(kinds).toContain(`message:${msg.id}`);
    expect(kinds).toContain(`reply:${replyBody.id}`);
    // 会話は古いものが上、新しいものが下 (CN-14)
    expect(kinds.indexOf(`message:${msg.id}`)).toBeLessThan(kinds.indexOf(`reply:${replyBody.id}`));
  });
  it("様子の usage_limit_until が snapshot に出て、省いた更新では保たれ、null で消える", async () => {
    const put = await req("/v1/console/conductor", {
      method: "PUT",
      body: JSON.stringify({
        state: "idle",
        session_id: "session-1",
        heartbeat_at: "2026-12-02T02:00:00.000Z",
        usage_limit_until: "2026-12-02T03:00:00.000Z",
      }),
    });
    expect(put.status).toBe(200);
    expect((put.body as { usage_limit_until: string | null }).usage_limit_until).toBe(
      "2026-12-02T03:00:00.000Z",
    );
    const svc = createConsoleService(env.DB);
    expect((await svc.snapshot()).conductor?.usage_limit_until).toBe("2026-12-02T03:00:00.000Z");
    const kept = await req("/v1/console/conductor", {
      method: "PUT",
      body: JSON.stringify({
        state: "working",
        session_id: "session-1",
        heartbeat_at: "2026-12-02T02:01:00.000Z",
      }),
    });
    expect((kept.body as { usage_limit_until: string | null }).usage_limit_until).toBe(
      "2026-12-02T03:00:00.000Z",
    );
    const cleared = await req("/v1/console/conductor", {
      method: "PUT",
      body: JSON.stringify({
        state: "idle",
        session_id: "session-1",
        heartbeat_at: "2026-12-02T03:01:00.000Z",
        usage_limit_until: null,
      }),
    });
    expect((cleared.body as { usage_limit_until: string | null }).usage_limit_until).toBeNull();
    expect((await svc.snapshot()).conductor?.usage_limit_until).toBeNull();
  });
  it("不正な返事と様子は 400", async () => {
    const badReply = await req("/v1/console/replies", {
      method: "POST",
      body: JSON.stringify({ text: "" }),
    });
    expect(badReply.status).toBe(400);
    const badState = await req("/v1/console/conductor", {
      method: "PUT",
      body: JSON.stringify({ state: "sleeping" }),
    });
    expect(badState.status).toBe(400);
  });
  it("Console の発言 (postMessage) は「現状確認」(action: check) を D1 に入れられ、pending に出る (migration 0024)", async () => {
    // Console の画面は RPC の postMessage で発言を書く (POST /v1/console/messages は chat 用の口)
    const svc = createConsoleService(env.DB);
    const created = (await svc.postMessage({ action: "check", ref: "tsk_0123456789abcdef" })) as {
      id: string;
      action: string;
    };
    expect(created.action).toBe("check");
    const pending = await req("/v1/console/messages?pending=1");
    expect(
      (pending.body as { items: { id: string; action: string }[] }).items.find(
        (i) => i.id === created.id,
      )?.action,
    ).toBe("check");
    // ref の無い check は断る
    await expect(svc.postMessage({ action: "check" })).rejects.toThrow();
  });
  it("POST /v1/console/messages (source: chat) は picked_at が created_at と同じで、pending に出ない (CN-16)", async () => {
    const created = await post("/v1/console/messages", {
      source: "chat",
      text: "アプリからの発言",
    });
    expect(created.status).toBe(201);
    const body = created.body as { source: string; picked_at: string; created_at: string };
    expect(body.source).toBe("chat");
    expect(body.picked_at).toBe(body.created_at);
    const pending = await req("/v1/console/messages?pending=1");
    expect(
      (pending.body as { items: { source: string }[] }).items.every((i) => i.source !== "chat"),
    ).toBe(true);
    const conv = await req("/v1/console/conversation");
    expect(conv.status).toBe(200);
    expect(
      (conv.body as { items: { source?: string }[] }).items.some((i) => i.source === "chat"),
    ).toBe(true);
  });
  it("GET /v1/console/messages/:id は人間の発言を 1 件返し、無い id は 404 (Worker を付ける前の確かめ)", async () => {
    const created = await post("/v1/console/messages", { source: "chat", text: "直して" });
    const id = (created.body as { id: string }).id;
    const got = await req(`/v1/console/messages/${id}`);
    expect(got.status).toBe(200);
    expect((got.body as { id: string; text: string }).text).toBe("直して");
    expect((await req("/v1/console/messages/con_00000000000000ff")).status).toBe(404);
  });
});

describe("画像の添付 (CN-26)", () => {
  // 1x1 の WebP らしいバイト列 (中身の検証はしない)
  const tiny = Buffer.from([1, 2, 3, 4, 5]).toString("base64");
  it("添付つきの伝言を保存し、会話と取得で読み戻せる", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({
      action: "note",
      text: "画像つき",
      attachments: [{ mime: "image/webp", data_base64: tiny }],
    });
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0]?.mime).toBe("image/webp");
    expect(msg.attachments[0]?.size).toBe(5);
    expect(msg.attachments[0]?.id).toMatch(/^att_[0-9a-f]{16}$/);
    const snap = await svc.snapshot();
    const item = snap.conversation.find((i) => i.id === msg.id);
    expect(item?.attachments?.[0]?.id).toBe(msg.attachments[0]?.id);
    const data = await svc.attachment(msg.attachments[0]?.id as string);
    expect(data?.data_base64).toBe(tiny);
    expect(data?.size).toBe(5);
    // mod 用の HTTP でも取れる
    const res = await req(`/v1/console/attachments/${msg.attachments[0]?.id}`);
    expect(res.status).toBe(200);
    expect((res.body as { data_base64: string }).data_base64).toBe(tiny);
    const missing = await req("/v1/console/attachments/att_0000000000000000");
    expect(missing.status).toBe(404);
    // pending の一覧にもメタが載る (mod が pick の前に添付を知る)
    const pending = await req("/v1/console/messages?pending=1");
    const listed = (pending.body as { items: { id: string; attachments: unknown[] }[] }).items.find(
      (i) => i.id === msg.id,
    );
    expect(listed?.attachments).toHaveLength(1);
  });
  it("1.5MB を超える添付は 413 で断る", async () => {
    const svc = createConsoleService(env.DB);
    const big = Buffer.alloc(1_572_865, 7).toString("base64");
    const err = await svc
      .postMessage({
        action: "note",
        text: "大きい",
        attachments: [{ mime: "image/webp", data_base64: big }],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { status?: number }).status).toBe(413);
  });
});

describe("Conductor からの画像 (返事と判断)", () => {
  const tiny = Buffer.from([1, 2, 3, 4, 5]).toString("base64");
  it("返事の添付を保存し、会話と取得で読み戻せる。同じ turn の追記でも付く", async () => {
    const svc = createConsoleService(env.DB);
    const first = await req("/v1/console/replies", {
      method: "POST",
      body: JSON.stringify({
        text: "画面はこれです",
        turn_id: "turn-img-1",
        attachments: [{ mime: "image/png", data_base64: tiny }],
      }),
    });
    expect(first.status).toBe(201);
    const firstBody = first.body as { id: string; attachments: { id: string }[] };
    expect(firstBody.attachments).toHaveLength(1);
    const second = await req("/v1/console/replies", {
      method: "POST",
      body: JSON.stringify({
        text: "拡大はこちら",
        turn_id: "turn-img-1",
        attachments: [{ mime: "image/png", data_base64: tiny }],
      }),
    });
    expect((second.body as { id: string }).id).toBe(firstBody.id);
    expect((second.body as { attachments: unknown[] }).attachments).toHaveLength(2);
    const snap = await svc.snapshot();
    const item = snap.conversation.find((i) => i.id === firstBody.id);
    expect(item?.attachments).toHaveLength(2);
    const data = await svc.attachment(firstBody.attachments[0]?.id as string);
    expect(data?.data_base64).toBe(tiny);
  });
  it("会話が100件を超えても snapshot が読める (D1 の値の数の上限)", async () => {
    // 120 回 POST すると mac-a の負荷の下で時間切れになるので、行をまとめて入れる
    const statements = Array.from({ length: 120 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 2, 2, 0, 0, i)).toISOString();
      return env.DB.prepare(
        "INSERT INTO console_replies (id, text, in_reply_to, turn_id, created_at, finalized_at) VALUES (?, ?, NULL, ?, ?, ?)",
      ).bind(`many-reply-${i}`, `多い返事 ${i}`, `turn-many-${i}`, ts, ts);
    });
    await env.DB.batch(statements);
    const snap = await createConsoleService(env.DB).snapshot();
    expect(snap.conversation.length).toBe(50);
  });
  it("判断 (agenda) の添付を保存し、GET と snapshot で読み戻せる", async () => {
    const created = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "この説明欄で合っていますか",
      options: ["合っている", "違う"],
      attachments: [{ mime: "image/jpeg", data_base64: tiny }],
    });
    expect(created.status).toBe(201);
    const body = created.body as { id: string; attachments: { id: string; mime: string }[] };
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0]?.mime).toBe("image/jpeg");
    const list = await req("/v1/agenda?status=open");
    const listed = (list.body as { items: { id: string; attachments: unknown[] }[] }).items.find(
      (i) => i.id === body.id,
    );
    expect(listed?.attachments).toHaveLength(1);
    const svc = createConsoleService(env.DB);
    const snap = await svc.snapshot();
    expect(snap.agenda.find((a) => a.id === body.id)?.attachments).toHaveLength(1);
    const data = await svc.attachment(body.attachments[0]?.id as string);
    expect(data?.data_base64).toBe(tiny);
  });
  it("返事と判断の大きすぎる添付は 413 で断る", async () => {
    const big = Buffer.alloc(1_572_865, 7).toString("base64");
    const reply = await req("/v1/console/replies", {
      method: "POST",
      body: JSON.stringify({
        text: "大きい",
        attachments: [{ mime: "image/png", data_base64: big }],
      }),
    });
    expect(reply.status).toBe(413);
    const agenda = await post("/v1/agenda", {
      kind: "followup",
      content: "大きい",
      attachments: [{ mime: "image/png", data_base64: big }],
    });
    expect(agenda.status).toBe(413);
  });
});

describe("返事をすぐ出す (CN-25)", () => {
  it("同じ turn_id の返事は1件に追記され、確定したら追記できない", async () => {
    const post = (body: unknown) =>
      req("/v1/console/replies", { method: "POST", body: JSON.stringify(body) });
    const first = await post({ text: "まず様子を見ます", turn_id: "turn-cn25" });
    expect(first.status).toBe(201);
    const firstId = (first.body as { id: string }).id;
    const second = await post({ text: "次に直します", turn_id: "turn-cn25" });
    expect(second.status).toBe(201);
    expect((second.body as { id: string }).id).toBe(firstId);
    expect((second.body as { text: string }).text).toBe("まず様子を見ます\n\n次に直します");
    const svc = createConsoleService(env.DB);
    const snap = await svc.snapshot();
    const replies = snap.conversation.filter((i) => i.kind === "reply" && i.id === firstId);
    expect(replies).toHaveLength(1);
    const fin = await req("/v1/console/replies/finalize", {
      method: "POST",
      body: JSON.stringify({ turn_id: "turn-cn25" }),
    });
    expect(fin.status).toBe(200);
    expect((fin.body as { finalized: boolean }).finalized).toBe(true);
    const late = await post({ text: "遅れた文", turn_id: "turn-cn25" });
    expect(late.status).toBe(409);
    const unknown = await req("/v1/console/replies/finalize", {
      method: "POST",
      body: JSON.stringify({ turn_id: "turn-nothing" }),
    });
    expect((unknown.body as { finalized: boolean }).finalized).toBe(false);
  });
  it("waitForChange は25秒で切り、変化があれば true を返す", async () => {
    const noInbox = createConsoleService(env.DB);
    await expect(noInbox.waitForChange(25_000)).resolves.toBe(false);
    let seen = 0;
    const withInbox = createConsoleService(env.DB, {
      waitInbox: async (ms) => {
        seen = ms;
        return true;
      },
    });
    await expect(withInbox.waitForChange(60_000)).resolves.toBe(true);
    expect(seen).toBe(25_000);
    const timeout = createConsoleService(env.DB, { waitInbox: async () => false });
    await expect(timeout.waitForChange(25_000)).resolves.toBe(false);
  });
  it("ConsoleInbox の待ちは notify で解け、解けた接続は閉じる", async () => {
    const ws = new FakeSocket();
    const waiting = waitOnSocket(ws, 5_000);
    expect(notifySockets([ws])).toBe(1);
    await expect(waiting).resolves.toBe(true);
    expect(ws.closed).toBe(true);
    expect(notifySockets([ws])).toBe(0);
    const idle = new FakeSocket();
    await expect(waitOnSocket(idle, 30)).resolves.toBe(false);
    expect(idle.closed).toBe(true);
  });
});

describe("snapshot のタスク (FIX-61)", () => {
  it("active な lease のタスクは完了していても snapshot に入り、lease の無い完了タスクは入らない", async () => {
    const ts = "2026-11-29T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('p61', 'P61', NULL, '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('e61', 'muse', 'E61', NULL, '[]', '[]', NULL, '{}', 1, 10, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_61leased', 'p61', NULL, '完了したが lease 中の作業', 'done', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_61plain', 'p61', NULL, '完了しただけの作業', 'done', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES ('lse_61', 'e61', 'p61', 'tsk_61leased', 'active', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    const svc = createConsoleService(env.DB);
    const snap = await svc.snapshot();
    const ids = snap.tasks.map((t) => t.id);
    expect(ids).toContain("tsk_61leased");
    expect(ids).not.toContain("tsk_61plain");
    expect(snap.tasks.find((t) => t.id === "tsk_61leased")?.title).toBe(
      "完了したが lease 中の作業",
    );
  });
});

describe("整理役のタスクと lease", () => {
  it("Console のタスク一覧・終わったタスク・検索・lease 一覧に出ない", async () => {
    const ts = "2026-12-14T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('org-proj', 'org-proj', NULL, '{}', 'active', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('org-agent', 'codex', 'org-agent', NULL, '[]', '[]', NULL, '{}', 1, 10, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_org_open', 'org-proj', NULL, '記憶の整理役', 'in_progress', '', ?, ?, ?)",
    )
      .bind(JSON.stringify({ organizer: true }), ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_org_done', 'org-proj', NULL, '記憶の整理役', 'cancelled', '', ?, ?, ?)",
    )
      .bind(JSON.stringify({ organizer: true }), ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES ('lse_org', 'org-agent', 'org-proj', 'tsk_org_open', 'active', ?, ?, ?)",
    )
      .bind(JSON.stringify({ organizer: true }), ts, ts)
      .run();
    const svc = createConsoleService(env.DB);
    const snap = await svc.snapshot();
    expect(snap.tasks.map((t) => t.id)).not.toContain("tsk_org_open");
    expect(snap.leases.map((l) => l.id)).not.toContain("lse_org");
    const finished = await svc.finishedTasks("org-proj");
    expect(finished.tasks.map((t) => t.id)).not.toContain("tsk_org_done");
    expect(finished.total).toBe(0);
    expect((await svc.searchTasks("記憶の整理役")).map((t) => t.id)).not.toContain("tsk_org_open");
  });
});

describe("終わったタスク (finishedTasks)", () => {
  it("そのプロジェクトの done / cancelled だけを updated_at の新しい順に返し、snapshot には入らない", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('other-proj', 'other-proj', NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    const seed = async (
      id: string,
      projectId: string | null,
      status: string,
      updatedAt: string,
    ) => {
      await env.DB.prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, '', '{}', ?, ?)",
      )
        .bind(id, projectId, `終わった確認 ${id}`, status, updatedAt, updatedAt)
        .run();
    };
    await seed("tsk_fin_old", "demo42", "done", "2026-01-01T00:00:00.000Z");
    await seed("tsk_fin_new", "demo42", "cancelled", "2026-01-03T00:00:00.000Z");
    await seed("tsk_fin_mid", "demo42", "done", "2026-01-02T00:00:00.000Z");
    await seed("tsk_fin_open", "demo42", "in_progress", "2026-01-04T00:00:00.000Z");
    await seed("tsk_fin_other", "other-proj", "done", "2026-01-05T00:00:00.000Z");
    await seed("tsk_fin_none", null, "done", "2026-01-06T00:00:00.000Z");

    const page = await svc.finishedTasks("demo42");
    expect(page.total).toBe(3);
    expect(page.limit).toBe(20);
    expect(page.offset).toBe(0);
    expect(page.tasks.map((t) => t.id)).toEqual(["tsk_fin_new", "tsk_fin_mid", "tsk_fin_old"]);
    expect(page.tasks.map((t) => t.status)).toEqual(["cancelled", "done", "done"]);

    // snapshot には終わったタスクは入らない (進行中のものは入る)
    const snap = await svc.snapshot();
    expect(snap.tasks.map((t) => t.id)).not.toContain("tsk_fin_new");
    expect(snap.tasks.map((t) => t.id)).toContain("tsk_fin_open");

    // プロジェクト無しは project_id が NULL のものだけ
    const nonePage = await svc.finishedTasks(null);
    expect(nonePage.tasks.map((t) => t.id)).toContain("tsk_fin_none");
    expect(nonePage.tasks.map((t) => t.id)).not.toContain("tsk_fin_old");
  });

  it("20件ずつ読み足せる (limit / offset と総数)", async () => {
    const svc = createConsoleService(env.DB);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('fin-page', 'fin-page', NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    for (let i = 0; i < 25; i++) {
      const suffix = String(i).padStart(2, "0");
      await env.DB.prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, 'fin-page', NULL, ?, 'done', '', '{}', ?, ?)",
      )
        .bind(
          `tsk_finpage_${suffix}`,
          `ページ確認 ${suffix}`,
          `2026-02-01T00:${suffix}:00.000Z`,
          `2026-02-01T00:${suffix}:00.000Z`,
        )
        .run();
    }
    const first = await svc.finishedTasks("fin-page", 20, 0);
    expect(first.total).toBe(25);
    expect(first.tasks).toHaveLength(20);
    expect(first.tasks[0]?.id).toBe("tsk_finpage_24");
    const rest = await svc.finishedTasks("fin-page", 20, 20);
    expect(rest.tasks).toHaveLength(5);
    expect(rest.tasks[0]?.id).toBe("tsk_finpage_04");
    const ids = [...first.tasks, ...rest.tasks].map((t) => t.id);
    expect(new Set(ids).size).toBe(25);
    // 既定の大きさは20件
    const defaulted = await svc.finishedTasks("fin-page");
    expect(defaulted.limit).toBe(20);
    expect(defaulted.tasks).toHaveLength(20);
    // limit = 0 は件数だけ (見出しの先読み用): 行は返さず total だけが返る
    const countOnly = await svc.finishedTasks("fin-page", 0, 0);
    expect(countOnly.total).toBe(25);
    expect(countOnly.tasks).toEqual([]);
    expect(countOnly.limit).toBe(0);
  });
});

describe("タスクを消す (cancelTask)", () => {
  it("cancelTask でタスクが cancelled になり task.cancelled の出来事が残る", async () => {
    const svc = createConsoleService(env.DB);
    const ts = "2026-01-07T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_cancel_me', 'demo42', NULL, '消す確認', 'open', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    expect(await svc.cancelTask("tsk_cancel_me")).toEqual({ ok: true });
    const row = await env.DB.prepare("SELECT status FROM tasks WHERE id = 'tsk_cancel_me'").first<{
      status: string;
    }>();
    expect(row?.status).toBe("cancelled");
    const events = await env.DB.prepare(
      "SELECT type FROM events WHERE task_id = 'tsk_cancel_me' AND type = 'task.cancelled'",
    ).all();
    expect(events.results).toHaveLength(1);
    // 終わったタスクとして引ける
    const page = await svc.finishedTasks("demo42");
    expect(page.tasks.map((t) => t.id)).toContain("tsk_cancel_me");
    // 2回目も出来事は増えない
    expect(await svc.cancelTask("tsk_cancel_me")).toEqual({ ok: true });
    const again = await env.DB.prepare(
      "SELECT type FROM events WHERE task_id = 'tsk_cancel_me' AND type = 'task.cancelled'",
    ).all();
    expect(again.results).toHaveLength(1);
    // 無いタスクは 404
    await expect(svc.cancelTask("tsk_no_such_task")).rejects.toThrow();
  });

  it("waiting_on: hold と condition を持ち、取り消し済みの子がいる open のタスクも消せる", async () => {
    const svc = createConsoleService(env.DB);
    const ts = "2026-01-07T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('cancel-hold', 'cancel-hold', NULL, '{}', 'active', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_cancel_hold', 'cancel-hold', NULL, '止めた作業', 'open', '', ?, ?, ?)",
    )
      .bind(JSON.stringify({ waiting_on: "hold", condition: "人間が着手を言うまで" }), ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES ('tsk_cancel_hold_child', 'cancel-hold', 'tsk_cancel_hold', '子の作業', 'cancelled', '', '{}', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    expect(await svc.cancelTask("tsk_cancel_hold")).toEqual({ ok: true });
    const row = await env.DB.prepare(
      "SELECT status FROM tasks WHERE id = 'tsk_cancel_hold'",
    ).first<{ status: string }>();
    expect(row?.status).toBe("cancelled");
    const events = await env.DB.prepare(
      "SELECT type FROM events WHERE task_id = 'tsk_cancel_hold' AND type = 'task.cancelled'",
    ).all();
    expect(events.results).toHaveLength(1);
  });
});

describe("プロジェクトの並び替え (FIX-66)", () => {
  const ids = ["fix66-a", "fix66-b", "fix66-c"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM projects WHERE id LIKE 'fix66-%'").run();
  });
  it("reorderProjects で sort_order が振り直され、一覧がその順で返る", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    // 既定は id の順
    const before = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(before.map((p) => p.id)).toEqual(["fix66-a", "fix66-b", "fix66-c"]);
    expect(await svc.reorderProjects(["fix66-c", "fix66-a", "fix66-b"])).toEqual({ ok: true });
    const after = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(after.map((p) => p.id)).toEqual(["fix66-c", "fix66-a", "fix66-b"]);
    expect(after.map((p) => p.sort_order)).toEqual([10, 20, 30]);
    // snapshot でも同じ順に出る
    const snap = await svc.snapshot();
    expect(snap.projects.filter((p) => ids.includes(p.id)).map((p) => p.id)).toEqual([
      "fix66-c",
      "fix66-a",
      "fix66-b",
    ]);
    // 不正な指定は拒む
    await expect(svc.reorderProjects([])).rejects.toThrow("並びの指定が不正");
  });
});

describe("プロジェクトを左の一覧から隠す", () => {
  const ids = ["hide-a", "hide-b"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM projects WHERE id LIKE 'hide-%'").run();
  });
  it("setProjectHidden で hidden_at が付き外れし、並び順は変わらない", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, NULL, '{}', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    await svc.reorderProjects(["hide-b", "hide-a"]);
    const before = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(before.map((p) => p.hidden_at)).toEqual([null, null]);
    expect(await svc.setProjectHidden("hide-b", true)).toEqual({ ok: true });
    const hidden = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(hidden.map((p) => p.id)).toEqual(["hide-b", "hide-a"]);
    expect(typeof hidden[0]?.hidden_at).toBe("string");
    expect(hidden.map((p) => p.sort_order)).toEqual(before.map((p) => p.sort_order));
    // snapshot にも hidden_at が載る (隠しても一覧から外さない)
    const snap = await svc.snapshot();
    expect(snap.projects.find((p) => p.id === "hide-b")?.hidden_at).toBe(hidden[0]?.hidden_at);
    expect(await svc.setProjectHidden("hide-b", false)).toEqual({ ok: true });
    const shown = (await svc.projects()).filter((p) => ids.includes(p.id));
    expect(shown.map((p) => p.hidden_at)).toEqual([null, null]);
    // 無いプロジェクトは ok: false
    expect(await svc.setProjectHidden("hide-none", true)).toEqual({ ok: false });
  });
});

describe("エージェントの設定の変更", () => {
  const ids = ["exset-a", "exset-b", "exset-c"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM agents WHERE id LIKE 'exset-%'").run();
  });
  it("優先の順を保存でき、一覧がその順で返る", async () => {
    const svc = createConsoleService(env.DB);
    for (const id of ids) {
      await env.DB.prepare(
        "INSERT INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES (?, 'claude', ?, '[]', '[]', '{}', 1, 100, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
        .bind(id, id)
        .run();
    }
    // 優先の順が無い行は末尾に寄り、その中は id の順
    const before = (await svc.agents()).filter((e) => ids.includes(e.id));
    expect(before.map((e) => e.id)).toEqual(["exset-a", "exset-b", "exset-c"]);
    // すべてのエージェントを1回ずつ並べる。exset の3件を先頭に置き、ほかはいまの順のまま後ろへ
    const others = (await svc.agents()).map((e) => e.id).filter((id) => !ids.includes(id));
    expect(await svc.reorderAgents(["exset-c", "exset-a", "exset-b", ...others])).toEqual({
      ok: true,
    });
    const after = (await svc.agents()).filter((e) => ids.includes(e.id));
    expect(after.map((e) => e.id)).toEqual(["exset-c", "exset-a", "exset-b"]);
    expect(after.map((e) => e.sort_order)).toEqual([10, 20, 30]);
    await expect(svc.reorderAgents([])).rejects.toThrow("並びの指定が不正");
    // 抜け・知らない id・重なりは、前の順を残さずに断る
    await expect(svc.reorderAgents(["exset-c", "exset-a", ...others])).rejects.toThrow(
      "一覧に含まれていない ID（exset-b）",
    );
    await expect(
      svc.reorderAgents(["exset-c", "exset-a", "exset-b", "exset-x", ...others]),
    ).rejects.toThrow("未登録の ID（exset-x）");
    await expect(
      svc.reorderAgents(["exset-c", "exset-a", "exset-b", "exset-b", ...others]),
    ).rejects.toThrow("同じ ID が複数回");
  });
  it("使う／使わないと同時に動かせる数を変えられ、指定の無い・不正な値は断る", async () => {
    const svc = createConsoleService(env.DB);
    expect(
      await svc.updateAgentSettings("exset-a", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: true });
    let a = (await svc.agents()).find((e) => e.id === "exset-a");
    expect(a?.enabled).toBe(false);
    expect(a?.max_concurrency).toBeNull();
    expect(await svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 3 })).toEqual(
      {
        ok: true,
      },
    );
    a = (await svc.agents()).find((e) => e.id === "exset-a");
    expect(a?.enabled).toBe(true);
    expect(a?.max_concurrency).toBe(3);
    expect(
      await svc.updateAgentSettings("exset-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    // どちらの項目も補わない。欠けた項目の名前を付けて断る
    await expect(svc.updateAgentSettings("exset-a", {})).rejects.toThrow(
      "指定がありません: enabled, max_concurrency",
    );
    await expect(svc.updateAgentSettings("exset-a", { enabled: false })).rejects.toThrow(
      "指定がありません: max_concurrency",
    );
    await expect(svc.updateAgentSettings("exset-a", { max_concurrency: 2 })).rejects.toThrow(
      "指定がありません: enabled",
    );
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: "yes", max_concurrency: null }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 0 }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateAgentSettings("exset-a", { enabled: true, max_concurrency: 1.5 }),
    ).rejects.toThrow("不正");
  });
});

describe("リソース画面のエージェントと台 (snapshot)", () => {
  const TS = "2026-12-10T00:00:00.000Z";
  const hostIds = ["mac-a", "mac-b", "win-a", "cloud"];
  const agentIds = ["res-conductor", "res-claude", "res-claude-api", "res-muse"];
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM events WHERE lease_id LIKE 'lse_res%'").run();
    await env.DB.prepare("DELETE FROM leases WHERE id LIKE 'lse_res%'").run();
    await env.DB.prepare("DELETE FROM tasks WHERE id = 'res-task'").run();
    await env.DB.prepare("DELETE FROM hosts WHERE id LIKE 'res-%'").run();
    await env.DB.prepare("DELETE FROM agents WHERE id LIKE 'res-%'").run();
    await env.DB.prepare(
      "DELETE FROM hosts WHERE id IN ('mac-a', 'mac-b', 'win-a', 'cloud')",
    ).run();
    await env.DB.prepare("DELETE FROM projects WHERE id = 'res-proj'").run();
  });
  it("snapshot にエージェントと台・組める台・台ごとの active・接続・lease の agent_id/host_id が出る", async () => {
    const db = env.DB;
    await db
      .prepare(
        "INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('res-proj', 'UE5', 'o/ue5', '{}', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    const host = (
      id: string,
      name: string,
      start: string,
      labels: string[],
      max: number | null,
      config: Record<string, unknown>,
      sort: number,
    ) =>
      db
        .prepare(
          "INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, config, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?)",
        )
        .bind(id, name, start, JSON.stringify(labels), max, JSON.stringify(config), sort, TS, TS)
        .run();
    await host(
      "mac-a",
      "mac-a",
      "relay",
      ["os:macos", "tool:claude", "tool:unity", "reach:ssh"],
      4,
      { ssh_host: "mac-a" },
      10,
    );
    await host(
      "mac-b",
      "mac-b",
      "relay",
      ["os:macos", "tool:claude", "tool:unity", "tool:xcode", "tool:unreal", "reach:ssh"],
      2,
      { ssh_host: "mac-b" },
      20,
    );
    await host(
      "win-a",
      "win-a",
      "relay",
      ["os:windows", "os:linux", "tool:claude", "tool:unity", "tool:unreal", "reach:ssh"],
      3,
      { ssh_host: "win-a" },
      30,
    );
    await host(
      "cloud",
      "クラウド",
      "container",
      ["os:linux", "tool:claude"],
      null,
      { environment_id: "env_x" },
      40,
    );
    const agent = (
      id: string,
      kind: string,
      name: string,
      needs: string[],
      max: number | null,
      config: Record<string, unknown>,
      sort: number,
    ) =>
      db
        .prepare(
          "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, '[]', ?, ?, 1, ?, ?, ?)",
        )
        .bind(id, kind, name, JSON.stringify(needs), max, JSON.stringify(config), sort, TS, TS)
        .run();
    await agent(
      "res-conductor",
      "conductor",
      "Conductor",
      ["tool:claude"],
      null,
      { relay_host: "mac-a" },
      10,
    );
    await agent("res-claude", "claude", "Claude", ["tool:claude"], null, {}, 20);
    await agent(
      "res-claude-api",
      "claude-api",
      "Claude API",
      ["tool:claude", "reach:ssh"],
      1,
      {},
      30,
    );
    await agent("res-muse", "muse", "Muse", ["reach:ssh"], null, { control_host: "mac-a" }, 40);
    const lease = (id: string, agentId: string, hostId: string) =>
      db
        .prepare(
          "INSERT INTO leases (id, project_id, task_id, status, external_ref, agent_id, host_id, acquired_at, updated_at) VALUES (?, 'res-proj', NULL, 'active', '{}', ?, ?, ?, ?)",
        )
        .bind(id, agentId, hostId, TS, TS)
        .run();
    await lease("lse_res1", "res-muse", "mac-b");
    await lease("lse_res2", "res-muse", "win-a");
    await lease("lse_res3", "res-conductor", "mac-a");

    // win-a だけ切れていることにする (つながりは D1 の relay_agent_status)
    await writeRelayAgentStatus(db, "mac-a", true);
    await writeRelayAgentStatus(db, "mac-b", true);
    await writeRelayAgentStatus(db, "win-a", false);
    const svc = createConsoleService(db);
    const snap = await svc.snapshot();
    const agents = (snap.agents ?? []).filter((a) => agentIds.includes(a.id));
    const hosts = (snap.hosts ?? []).filter((h) => hostIds.includes(h.id));
    expect(agents.map((a) => a.id)).toEqual(agentIds);
    expect(hosts.map((h) => h.id)).toEqual(hostIds);
    const byAgent = new Map(agents.map((a) => [a.id, a] as const));
    expect(byAgent.get("res-conductor")?.fit_host_ids).toEqual(["mac-a"]);
    expect(byAgent.get("res-claude")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a", "cloud"]);
    expect(byAgent.get("res-claude-api")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(byAgent.get("res-muse")?.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(byAgent.get("res-muse")?.active).toBe(2);
    const byHost = new Map(hosts.map((h) => [h.id, h] as const));
    // Conductor の lease は台の active に数えない
    expect(byHost.get("mac-a")?.active).toBe(0);
    expect(byHost.get("mac-b")?.active).toBe(1);
    expect(byHost.get("win-a")?.active).toBe(1);
    expect(byHost.get("cloud")?.active).toBe(0);
    expect(byHost.get("mac-a")?.connected).toBe(true);
    expect(byHost.get("win-a")?.connected).toBe(false);
    expect(byHost.get("cloud")?.connected).toBeNull();
    const leases = snap.leases
      .filter((l) => l.id.startsWith("lse_res"))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(leases.map((l) => [l.agent_id, l.host_id])).toEqual([
      ["res-muse", "mac-b"],
      ["res-muse", "win-a"],
      ["res-conductor", "mac-a"],
    ]);
    expect(snap.agents?.find((e) => e.id === "res-muse")?.fit_host_ids).toContain("mac-b");
  });
  it("エージェントと台の使う／使わない・同時に動かせる数を変えられ、指定の無い・不正な値は断る", async () => {
    const svc = createConsoleService(env.DB);
    expect(
      await svc.updateAgentSettings("res-claude-api", { enabled: false, max_concurrency: 2 }),
    ).toEqual({ ok: true });
    let agent = (await svc.agents()).find((a) => a.id === "res-claude-api");
    expect(agent?.enabled).toBe(false);
    expect(agent?.max_concurrency).toBe(2);
    expect(
      await svc.updateHostSettings("mac-b", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: true });
    let host = (await svc.hosts()).find((h) => h.id === "mac-b");
    expect(host?.enabled).toBe(false);
    expect(host?.max_concurrency).toBeNull();
    // 元に戻す
    await svc.updateAgentSettings("res-claude-api", { enabled: true, max_concurrency: 1 });
    await svc.updateHostSettings("mac-b", { enabled: true, max_concurrency: 2 });
    agent = (await svc.agents()).find((a) => a.id === "res-claude-api");
    host = (await svc.hosts()).find((h) => h.id === "mac-b");
    expect(agent?.enabled).toBe(true);
    expect(host?.enabled).toBe(true);
    expect(
      await svc.updateAgentSettings("res-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    expect(
      await svc.updateHostSettings("res-none", { enabled: false, max_concurrency: null }),
    ).toEqual({ ok: false });
    await expect(svc.updateAgentSettings("res-claude", {})).rejects.toThrow(
      "指定がありません: enabled, max_concurrency",
    );
    await expect(svc.updateHostSettings("mac-a", { enabled: true })).rejects.toThrow(
      "指定がありません: max_concurrency",
    );
    await expect(
      svc.updateAgentSettings("res-claude", { enabled: "yes", max_concurrency: null }),
    ).rejects.toThrow("不正");
    await expect(
      svc.updateHostSettings("mac-a", { enabled: true, max_concurrency: 0 }),
    ).rejects.toThrow("不正");
  });
  it("エージェントと台の優先の順を保存すると隣と sort_order が入れ替わり、一覧の並びが変わる", async () => {
    const svc = createConsoleService(env.DB);
    const swapNeighbor = async (
      list: () => Promise<{ id: string; sort_order: number }[]>,
      reorder: (ids: string[]) => Promise<{ ok: boolean }>,
      id: string,
    ) => {
      // いまの並びで振り直してから、隣と入れ替える
      const before = await list();
      expect(await reorder(before.map((x) => x.id))).toEqual({ ok: true });
      const normalized = await list();
      const i = normalized.findIndex((x) => x.id === id);
      const neighbor = normalized[i + 1] as { id: string; sort_order: number };
      const ids = normalized.map((x) => x.id);
      ids[i] = neighbor.id;
      ids[i + 1] = id;
      expect(await reorder(ids)).toEqual({ ok: true });
      const after = await list();
      expect(after.map((x) => x.id)).toEqual(ids);
      expect(after.find((x) => x.id === id)?.sort_order).toBe(neighbor.sort_order);
      expect(after.find((x) => x.id === neighbor.id)?.sort_order).toBe(normalized[i]?.sort_order);
      // 元の並びに戻す (あとのテストの fit_host_ids の順を変えない)
      expect(await reorder(normalized.map((x) => x.id))).toEqual({ ok: true });
    };
    await swapNeighbor(
      () => svc.agents(),
      (ids) => svc.reorderAgents(ids),
      "res-claude",
    );
    await swapNeighbor(
      () => svc.hosts(),
      (ids) => svc.reorderHosts(ids),
      "mac-a",
    );
    await expect(svc.reorderAgents([])).rejects.toThrow("並びの指定が不正");
    await expect(svc.reorderHosts(["mac-a"])).rejects.toThrow(
      "ホストの並び順を保存できません。一覧に含まれていない ID",
    );
  });
  it("agent(id)・host(id) は本体・active な lease・経過 (新しい順、上限50件) を返し、索引で引く", async () => {
    const db = env.DB;
    await db
      .prepare(
        "INSERT INTO tasks (id, project_id, title, status, notes, data, created_at, updated_at) VALUES ('res-task', 'res-proj', '終わった作業', 'done', '', '{}', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    // 閉じた lease の経過も詳細に出る (cloud で終わった Claude API の作業)
    await db
      .prepare(
        "INSERT INTO leases (id, project_id, task_id, status, external_ref, agent_id, host_id, acquired_at, updated_at) VALUES ('lse_res9', 'res-proj', 'res-task', 'released', '{}', 'res-claude-api', 'cloud', ?, ?)",
      )
      .bind(TS, TS)
      .run();
    const event = (leaseId: string, taskId: string | null, type: string, payload: object) =>
      db
        .prepare(
          "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(taskId, leaseId, type, JSON.stringify(payload), TS)
        .run();
    await event("lse_res9", "res-task", "lease.acquired", {});
    await event("lse_res9", "res-task", "worker.status", { state: "finished" });
    await event("lse_res9", "res-task", "lease.released", { reason: "closed" });
    await event("lse_res3", null, "worker.status", { state: "working" });
    // 上限50件の確かめに、Muse の lease へ出来事を55件入れる
    await db.batch(
      Array.from({ length: 55 }, () =>
        db
          .prepare(
            "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (NULL, 'lse_res1', 'worker.status', ?, ?)",
          )
          .bind(JSON.stringify({ state: "working" }), TS),
      ),
    );
    await writeRelayAgentStatus(db, "mac-a", true);
    const svc = createConsoleService(db);

    const muse = await svc.agent("res-muse");
    expect(muse.agent.fit_host_ids).toEqual(["mac-a", "mac-b", "win-a"]);
    expect(muse.agent.active).toBe(2);
    expect(muse.leases.map((l) => l.id).sort()).toEqual(["lse_res1", "lse_res2"]);
    expect(muse.events).toHaveLength(50);
    expect(muse.events.every((e) => e.agent_id === "res-muse")).toBe(true);
    const seqs = muse.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));

    const api = await svc.agent("res-claude-api");
    expect(api.leases).toEqual([]);
    expect(api.events.map((e) => e.type)).toEqual([
      "lease.released",
      "worker.status",
      "lease.acquired",
    ]);
    expect(api.events[0]?.task_title).toBe("終わった作業");
    expect(api.events[0]?.host_id).toBe("cloud");

    const macA = await svc.host("mac-a");
    // 作業中の一覧には Conductor の lease も出すが、台の active には数えない
    expect(macA.leases.map((l) => l.id)).toEqual(["lse_res3"]);
    expect(macA.host.active).toBe(0);
    expect(macA.host.connected).toBe(true);
    expect(macA.events.map((e) => e.agent_id)).toEqual(["res-conductor"]);

    const cloud = await svc.host("cloud");
    expect(cloud.leases).toEqual([]);
    expect(cloud.host.connected).toBeNull();
    expect(cloud.events.map((e) => e.type)).toEqual([
      "lease.released",
      "worker.status",
      "lease.acquired",
    ]);
    await expect(svc.agent("res-none")).rejects.toBeTruthy();
    await expect(svc.host("res-none")).rejects.toBeTruthy();

    // lease と出来事の引き方が索引を使うこと (EXPLAIN QUERY PLAN)
    const plan = async (sql: string, bind: string): Promise<string> => {
      const { results } = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(bind)
        .all<{ detail: string }>();
      return results.map((r) => r.detail).join("\n");
    };
    expect(
      await plan(
        "SELECT * FROM leases WHERE status = 'active' AND agent_id = ? ORDER BY acquired_at",
        "res-muse",
      ),
    ).toContain("leases_agent_active");
    expect(
      await plan(
        "SELECT * FROM leases WHERE status = 'active' AND host_id = ? ORDER BY acquired_at",
        "mac-a",
      ),
    ).toContain("leases_host_active");
    expect(
      await plan(
        "SELECT id FROM leases WHERE status IN ('active', 'released') AND agent_id = ?",
        "res-muse",
      ),
    ).toContain("leases_agent_active");
    expect(
      await plan(
        "SELECT id FROM leases WHERE status IN ('active', 'released') AND host_id = ?",
        "mac-a",
      ),
    ).toContain("leases_host_active");
    expect(
      await plan(
        `SELECT e.*, t.title AS task_title, l.agent_id AS agent_id, l.host_id AS host_id,
                l.agent_id AS agent_id
         FROM events AS e INDEXED BY events_lease
         JOIN leases l ON l.id = e.lease_id
         LEFT JOIN tasks t ON t.id = COALESCE(e.task_id, l.task_id)
         WHERE e.lease_id IN (?) AND (e.type LIKE 'lease.%' OR e.type = 'worker.status')
         ORDER BY e.seq DESC LIMIT 50`,
        "lse_res1",
      ),
    ).toContain("events_lease");
  });
});

describe("古い会話のページ (conversationBefore)", () => {
  it("snapshot の一番古い発言から遡ると、同じ created_at が並んでも抜けも重なりも無く先頭まで読める", async () => {
    const ts = (i: number) => new Date(Date.UTC(2025, 0, 1, 0, 0, Math.floor(i / 4))).toISOString();
    // 4件ずつ同じ created_at にし、伝言と返事を交互に入れてページの境が同じ時刻の中に来るようにする
    const statements = Array.from({ length: 130 }, (_, i) =>
      i % 2 === 0
        ? env.DB.prepare(
            "INSERT INTO console_messages (id, action, ref, text, created_at) VALUES (?, 'note', NULL, ?, ?)",
          ).bind(`old-msg-${String(i).padStart(3, "0")}`, `古い伝言 ${i}`, ts(i))
        : env.DB.prepare(
            "INSERT INTO console_replies (id, text, in_reply_to, turn_id, created_at, finalized_at) VALUES (?, ?, NULL, ?, ?, ?)",
          ).bind(
            `old-rep-${String(i).padStart(3, "0")}`,
            `古い返事 ${i}`,
            `turn-old-${i}`,
            ts(i),
            ts(i),
          ),
    );
    await env.DB.batch(statements);
    const svc = createConsoleService(env.DB);
    const all = [
      ...(
        await env.DB.prepare("SELECT id, created_at FROM console_messages").all<{
          id: string;
          created_at: string;
        }>()
      ).results,
      ...(
        await env.DB.prepare("SELECT id, created_at FROM console_replies").all<{
          id: string;
          created_at: string;
        }>()
      ).results,
    ]
      .sort(compareConversationPosition)
      .map((r) => r.id);
    const snap = await svc.snapshot();
    let read = snap.conversation.map((i) => i.id);
    expect(read).toEqual(all.slice(-snap.conversation.length));
    let hasMore = true;
    let pages = 0;
    while (hasMore) {
      const head = read[0] as string;
      const headItem = all.indexOf(head);
      const cursorRow = (
        await env.DB.prepare(
          "SELECT created_at FROM console_messages WHERE id = ? UNION ALL SELECT created_at FROM console_replies WHERE id = ?",
        )
          .bind(head, head)
          .first<{ created_at: string }>()
      )?.created_at as string;
      const page = await svc.conversationBefore({ created_at: cursorRow, id: head }, 7);
      expect(page.items.map((i) => i.id)).toEqual(all.slice(Math.max(0, headItem - 7), headItem));
      read = [...page.items.map((i) => i.id), ...read];
      hasMore = page.has_more;
      pages += 1;
      expect(pages).toBeLessThan(200);
    }
    expect(read).toEqual(all);
  });
  it("before と limit は指定必須で、範囲の外は断る", async () => {
    const svc = createConsoleService(env.DB);
    const cursor = { created_at: "2025-01-01T00:00:00.000Z", id: "x" };
    await expect(svc.conversationBefore({ created_at: "", id: "x" }, 10)).rejects.toThrow();
    await expect(svc.conversationBefore({ created_at: "t", id: "" }, 10)).rejects.toThrow();
    await expect(svc.conversationBefore(cursor, 0)).rejects.toThrow();
    await expect(svc.conversationBefore(cursor, 101)).rejects.toThrow();
    await expect(svc.conversationBefore(cursor, 1.5)).rejects.toThrow();
  });
});

describe("D1 の値の数の上限 (1文100個まで)", () => {
  it("値を101個結ぶと落ち、100個なら通る", () => {
    const values = Array.from({ length: 101 }, (_, i) => i);
    expect(() => env.DB.prepare("SELECT 1").bind(...values)).toThrow(/too many SQL variables/);
    expect(() => env.DB.prepare("SELECT 1").bind(...values.slice(0, 100))).not.toThrow();
  });

  it("判断待ちが120件あっても agenda と snapshot が読める", async () => {
    const ts = "2026-03-01T00:00:00.000Z";
    const statements = Array.from({ length: 120 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at, resolved_at) VALUES (?, 'followup', ?, NULL, NULL, 'open', '[]', ?, ?, NULL)",
      ).bind(`d1lim-${i}`, `上限の確認 ${i}`, ts, ts),
    );
    await env.DB.batch(statements);
    try {
      const svc = createConsoleService(env.DB);
      const agenda = await svc.agenda();
      expect(agenda.filter((a) => a.id.startsWith("d1lim-"))).toHaveLength(120);
      const snap = await svc.snapshot();
      expect(snap.agenda.filter((a) => a.id.startsWith("d1lim-"))).toHaveLength(120);
    } finally {
      await env.DB.prepare("DELETE FROM agenda WHERE id LIKE 'd1lim-%'").run();
    }
  });

  it("lease が120件あっても snapshot の leases が読める (IN の分割)", async () => {
    const ts = "2026-03-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('d1lim-proj', 'd1lim', NULL, '{}', 'active', ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('d1lim-exec', 'claude', 'd1lim', NULL, '[]', '[]', NULL, '{}', 1, 10, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    const statements = Array.from({ length: 120 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO leases (id, agent_id, project_id, task_id, status, external_ref, acquired_at, updated_at) VALUES (?, 'd1lim-exec', 'd1lim-proj', NULL, 'active', '{}', ?, ?)",
      ).bind(`lse_d1lim${String(i).padStart(4, "0")}`, ts, ts),
    );
    await env.DB.batch(statements);
    try {
      const svc = createConsoleService(env.DB);
      const leases = await svc.leases();
      expect(leases.filter((l) => l.id.startsWith("lse_d1lim"))).toHaveLength(120);
      const detail = await svc.agent("d1lim-exec");
      expect(detail.leases).toHaveLength(120);
    } finally {
      await env.DB.prepare("DELETE FROM leases WHERE id LIKE 'lse_d1lim%'").run();
      await env.DB.prepare("DELETE FROM agents WHERE id = 'd1lim-exec'").run();
      await env.DB.prepare("DELETE FROM projects WHERE id = 'd1lim-proj'").run();
    }
  });
});
