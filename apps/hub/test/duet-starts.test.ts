import { expect, it } from "vitest";
import { admitDuetStarts } from "../src/routes/starts.js";
import { call, env, input, runner } from "./runner-fixture.js";

const later = new Date(Date.now() + 86_400_000).toISOString();
const grant = (value: Record<string, unknown>) => JSON.stringify(value);
let seq = 0;
async function drop(id: string, body: Record<string, unknown>) {
  const ts = new Date(Date.now() + seq++).toISOString();
  await env.DB.prepare(
    "INSERT INTO duet_start_inbox(id,input,status,reason,created_at,updated_at) VALUES (?,?,'pending',NULL,?,?)",
  )
    .bind(id, JSON.stringify(body), ts, ts)
    .run();
}
const inbox = (id: string) =>
  env.DB.prepare("SELECT status,reason FROM duet_start_inbox WHERE id=?")
    .bind(id)
    .first<{ status: string; reason: string | null }>();
const game = (id: string, extra: Record<string, unknown> = {}) => ({
  ...input,
  request_id: id,
  project_id: "game",
  kind: "codex",
  goal: `確認 ${id}`,
  ...extra,
});

it("人間の発言の無い依頼は、許可が無ければ受付箱からも起動依頼にならない", async () => {
  // 通常の依頼口は、これまでどおり人間の発言を求める。
  expect((await call("starts", game("direct"), "dot")).status).toBe(400);
  await drop("duet-nogrant", game("duet-nogrant"));
  env.DUET_START_GRANT = undefined;
  // Runner の取得は、許可が無ければ受付箱を読まずに残す。
  await call(`${runner}poll`, undefined, "relay");
  expect(await inbox("duet-nogrant")).toEqual({ status: "pending", reason: null });
  // cron の呼び出しでは理由を付けて断る。
  expect(await admitDuetStarts(env, true)).toBe(1);
  expect(await inbox("duet-nogrant")).toEqual({
    status: "refused",
    reason: "Duet からの起動は許可されていません",
  });
  expect((await call("starts/duet-nogrant")).status).toBe(404);
});

it("期限切れや形式の誤った許可では起動しない", async () => {
  for (const [value, reason] of [
    [grant({ projects: ["game"], kinds: ["codex"], expires_at: "2020-01-01T00:00:00Z" }), "期限"],
    [grant({ projects: ["game"], kinds: ["codex"] }), "形式"],
    [grant({ projects: ["game"], kinds: ["claude-cli"], expires_at: later }), "形式"],
    ["{", "読めません"],
  ] as const) {
    const id = `duet-bad-${seq}`;
    await drop(id, game(id));
    env.DUET_START_GRANT = value;
    await call(`${runner}poll`, undefined, "relay");
    expect(await inbox(id)).toEqual({ status: "pending", reason: null });
    await admitDuetStarts(env, true);
    expect((await inbox(id))?.reason).toContain(reason);
  }
});

it("人間が置いた許可の範囲の依頼だけを起動依頼に移し、出どころを残す", async () => {
  env.DUET_START_GRANT = grant({ projects: ["game"], kinds: ["codex"], expires_at: later });
  await drop("duet-ok", game("duet-ok"));
  await drop("duet-kind", game("duet-kind", { kind: "antigravity" }));
  await drop("duet-project", game("duet-project", { project_id: "quartetto" }));
  await drop("duet-mismatch", game("duet-other"));
  await drop("duet-human", game("duet-human", { human_message_id: "con_0123456789abcdef" }));
  await drop("duet-extra", game("duet-extra", { agent_id: "codex" }));
  const queued = (await call(`${runner}poll`, undefined, "relay")).body.queued;
  expect(queued).toContain("duet-ok");
  expect(await inbox("duet-ok")).toEqual({ status: "accepted", reason: null });
  expect((await inbox("duet-kind"))?.reason).toBe(
    "antigravity は Duet からの起動を許可されていません",
  );
  expect((await inbox("duet-project"))?.reason).toBe(
    "quartetto は Duet からの起動を許可されていません",
  );
  expect((await inbox("duet-mismatch"))?.reason).toBe(
    "request_id を受付箱の id と同じにしてください",
  );
  expect((await inbox("duet-human"))?.reason).toBe("Duet の依頼に human_message_id は書けません");
  expect((await inbox("duet-extra"))?.reason).toContain("依頼の形式が不正です");
  for (const id of ["duet-kind", "duet-project", "duet-mismatch", "duet-human", "duet-extra"])
    expect((await inbox(id))?.status).toBe("refused");

  const start = await call("starts/duet-ok");
  expect(start.status).toBe(200);
  expect(start.body.input.origin).toBe("duet");
  expect(start.body.kind).toBe("codex");
  // Duet の依頼は依頼用の鍵からは見えない。
  expect((await call("starts/duet-ok", undefined, "dot")).status).toBe(404);
  const events = await env.DB.prepare(
    "SELECT task_id,payload FROM events WHERE type='start.duet' AND json_extract(payload,'$.inbox_id')='duet-ok'",
  ).all<{ task_id: string; payload: string }>();
  expect(events.results).toHaveLength(1);
  expect(events.results[0]?.task_id).toBe(start.body.task_id);

  // 取り込んだ行は二度移さず、許可を取り下げても既存の依頼は残る。
  await call(`${runner}poll`, undefined, "relay");
  expect(
    await env.DB.prepare("SELECT count(*) n FROM worker_starts WHERE request_id='duet-ok'").first(
      "n",
    ),
  ).toBe(1);
  env.DUET_START_GRANT = undefined;
  expect((await call("starts/duet-ok")).status).toBe(200);
});

it("受付箱の id は duet- で始まるものだけを受ける", async () => {
  await expect(drop("example", game("example"))).rejects.toThrow();
});

it("Duet 専用鍵と許可を持つ依頼だけが API から受付箱へ入り、照会できる", async () => {
  const endpoint = "duet/starts";
  const id = "duet-http";
  const payload = game(id, { kind: "muse" });
  const token = "unit-test-duet";
  const active = grant({ projects: ["game"], kinds: ["muse"], expires_at: later });
  env.DUET_START_GRANT = active;
  expect((await call(endpoint, payload, token)).status).toBe(401);
  env.DUET_START_TOKEN = token;
  try {
    for (const invalid of ["", "hub", "dot", "relay"])
      expect((await call(endpoint, payload, invalid)).status).toBe(401);
    env.DUET_START_GRANT = undefined;
    expect((await call(endpoint, payload, token)).status).toBe(403);
    env.DUET_START_GRANT = active;
    expect((await call(endpoint, { ...payload, project_id: "quartetto" }, token)).status).toBe(403);
    expect((await call(endpoint, { ...payload, kind: "codex" }, token)).status).toBe(403);
    expect((await call(endpoint, { ...payload, request_id: "bad-id" }, token)).status).toBe(400);
    expect(
      (await call(endpoint, { ...payload, human_message_id: "con_0123456789abcdef" }, token))
        .status,
    ).toBe(400);
    expect((await call(endpoint, { ...payload, goal: "a".repeat(17000) }, token)).status).toBe(413);
    expect((await call(endpoint, { ...payload, status: "accepted" }, token)).status).toBe(400);
    expect(await inbox(id)).toBeNull();
    expect((await call(endpoint, payload, token)).status).toBe(202);
    expect((await call(endpoint, payload, token)).status).toBe(202);
    expect((await call(endpoint, { ...payload, goal: "別の指示" }, token)).status).toBe(409);
    expect((await call(`${endpoint}/${id}`, undefined, token)).body).toEqual({
      request_id: id,
      status: "pending",
      reason: null,
      worker_status: null,
    });
    expect((await call(`${endpoint}/${id}`, undefined, "hub")).status).toBe(401);
    await call(`${runner}poll?kinds=muse`, undefined, "relay");
    expect((await call(`${endpoint}/${id}`, undefined, token)).body.worker_status).toBe("queued");
    expect((await call(`starts/${id}`, undefined, token)).status).toBe(401);
    expect((await call("projects", undefined, token)).status).toBe(401);
    expect((await call("starts", payload, token)).status).toBe(401);
    env.DUET_START_GRANT = grant({ projects: ["quartetto"], kinds: ["muse"], expires_at: later });
    expect((await call(`${endpoint}/${id}`, undefined, token)).status).toBe(404);
    env.DUET_START_GRANT = undefined;
    expect((await call(`${endpoint}/${id}`, undefined, token)).status).toBe(403);
  } finally {
    env.DUET_START_TOKEN = undefined;
    env.DUET_START_GRANT = undefined;
  }
});
