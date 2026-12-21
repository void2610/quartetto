import { Miniflare } from "miniflare";
import { afterEach, expect, it } from "vitest";
import { type ExternalGrant, configuredGrants, externalStartId } from "../src/external-clients.js";
import {
  admitExternalStarts,
  externalStartStatus,
  submitExternalStart,
} from "../src/routes/starts.js";
import { applyMigrations } from "./read-cost.js";
import { call, env, input } from "./runner-fixture.js";

const grant: ExternalGrant = {
  id: "dot",
  projects: ["quartetto", "game"],
  kinds: ["codex"],
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
};
const submit = (
  request_id: string,
  body: Record<string, unknown> = {},
  access = grant,
  principal = "owner",
) => submitExternalStart(env, access, { ...input, request_id, kind: "codex", ...body }, principal);

afterEach(() => {
  env.EXTERNAL_START_CLIENTS = undefined;
});

it("MCP のみで起動し、以前のハッシュ付き設定でもリクエスト用の鍵は受け付けない", async () => {
  const old = { ...grant, token_sha256: "a".repeat(64) };
  expect(configuredGrants(JSON.stringify([old]))).toEqual([grant]);
  expect(configuredGrants(JSON.stringify([grant, { ...grant, id: "duet" }]))).toHaveLength(2);
  expect(configuredGrants(JSON.stringify([grant, grant]))).toEqual([]);
  expect(configuredGrants(JSON.stringify([old, { ...old, id: "duet" }]))).toEqual([]);
  expect(configuredGrants("bad")).toEqual([]);
  for (const endpoint of ["external/starts", "duet/starts"]) {
    expect((await call(endpoint, input, "dot")).status).toBe(401);
    expect((await call(`${endpoint}/retired`)).status).toBe(404);
  }
});

it("対象の種類・提供先・プロジェクト・ブランチ方針を受け付け前に検査する", async () => {
  for (const invalid of [
    { kind: "claude-cli" },
    { kind: "../codex" },
    { kind: "constructor" },
    { provider_id: "provider-a" },
    { agent_id: "codex" },
    { branch: "../main" },
  ])
    await expect(submit("invalid", invalid)).rejects.toMatchObject({ name: "ZodError" });
  await expect(submit("invalid", { acceptance: ["PR を出す"] })).rejects.toMatchObject({
    code: "validation_failed",
  });
  for (const denied of [{ kind: "muse" }, { project_id: "outside" }])
    await expect(submit("invalid", denied)).rejects.toMatchObject({ code: "forbidden" });
  expect(
    await env.DB.prepare("SELECT 1 FROM external_start_inbox WHERE request_id='invalid'").first(),
  ).toBeNull();
});

it("別リポジトリへの起動は記録前に止め、許可済みの正しい project_id だけを案内する", async () => {
  const goal = "Work on https://github.com/example/quartetto.";
  const wrong = { goal, project_id: "game" };
  await expect(submit("wrong-project", wrong)).rejects.toMatchObject({
    code: "project_repo_mismatch",
    details: { suggested_project_id: "quartetto" },
  });
  await expect(
    submit("wrong-project", wrong, { ...grant, projects: ["game"] }),
  ).rejects.toMatchObject({
    code: "project_repo_mismatch",
    details: {},
    message: expect.not.stringContaining("quartetto"),
  });
  expect(
    await env.DB.prepare(
      "SELECT 1 FROM external_start_inbox WHERE request_id='wrong-project'",
    ).first(),
  ).toBeNull();
  expect((await submit("wrong-project", { goal })).status).toBe("pending");
});

it("同じ権限を使う別の MCP 利用者には起動依頼を開示しない", async () => {
  const id = "shared";
  await submit(id);
  await expect(submit(id, {}, grant, "other")).rejects.toMatchObject({ code: "not_found" });
  await expect(externalStartStatus(env, grant, id, "quartetto", "other")).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(externalStartStatus(env, grant, id, "game", "owner")).rejects.toMatchObject({
    code: "not_found",
  });
  expect((await externalStartStatus(env, grant, id, "quartetto", "owner")).status).toBe("pending");
  expect(await externalStartId("duet", id)).not.toBe(await externalStartId("dot", id));
});

it("受付後にも期限を確認し、MCP の所有者が無い依頼を起動しない", async () => {
  const id = "expiring";
  await submit(id);
  env.EXTERNAL_START_CLIENTS = JSON.stringify([{ ...grant, expires_at: "2020-01-01T00:00:00Z" }]);
  expect(await admitExternalStarts(env, false)).toBe(0);
  await admitExternalStarts(env, true);
  expect((await externalStartStatus(env, grant, id, "quartetto", "owner")).status).toBe("refused");
  expect((await call(`starts/${await externalStartId("dot", id)}`)).status).toBe(404);
  env.EXTERNAL_START_CLIENTS = JSON.stringify([grant]);
  await submit("unowned");
  await env.DB.prepare(
    "UPDATE external_start_inbox SET mcp_owner=NULL WHERE request_id='unowned'",
  ).run();
  await admitExternalStarts(env, false);
  expect(
    await env.DB.prepare(
      "SELECT status FROM external_start_inbox WHERE request_id='unowned'",
    ).first("status"),
  ).toBe("refused");
  await expect(submit("unowned")).rejects.toMatchObject({ code: "not_found" });
});

it("0066 は旧受付の保留だけを終了し、履歴を維持する", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "external-migration" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (name) => name < "0066");
    await db
      .prepare(
        "INSERT INTO duet_start_inbox(id,input,status,created_at,updated_at) VALUES ('duet-pending','{}','pending','old','old'),('duet-accepted','{}','accepted','old','old')",
      )
      .run();
    await applyMigrations(db, (name) => name.startsWith("0066"));
    const { results } = await db
      .prepare("SELECT id,status FROM duet_start_inbox ORDER BY id")
      .all();
    expect(results).toEqual([
      { id: "duet-accepted", status: "accepted" },
      { id: "duet-pending", status: "refused" },
    ]);
    expect(await db.prepare("SELECT count(*) count FROM external_start_inbox").first("count")).toBe(
      0,
    );
    await db
      .prepare(
        "INSERT INTO external_start_inbox(client_id,request_id,input,status,created_at,updated_at) VALUES ('old','run','{}','accepted','old','old')",
      )
      .run();
    await applyMigrations(db, (name) => name.startsWith("0068"));
    expect(await db.prepare("SELECT mcp_owner,status FROM external_start_inbox").first()).toEqual({
      mcp_owner: null,
      status: "accepted",
    });
  } finally {
    await mf.dispose();
  }
});
