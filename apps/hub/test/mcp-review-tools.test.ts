import { createHmac } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { call, env, input, runner } from "./runner-fixture.js";

const app = createApp();
const reader = "r".repeat(43);
const ordinary = "o".repeat(43);
const foreign = "f".repeat(43);
const secret = "fixture-hub-webhook-hmac";
const sha1 = "1".repeat(40);
const sha2 = "2".repeat(40);
const noLeak = "MCP_REVIEW_PRIVATE_CONTENT";
const stamp = "2026-12-17T06:00:00.000Z";

type Reply = {
  error?: { code: number };
  result?: { tools?: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean };
};
async function rpc(method: string, params?: object, token = reader): Promise<Reply> {
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    env,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Reply;
}
const invoke = (name: string, args: object, token?: string) =>
  rpc("tools/call", { name, arguments: args }, token);
let delivery = 0;
async function webhook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  const res = await app.request(
    "/v1/github/webhook",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": `fixture-${++delivery}`,
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
      body,
    },
    env,
  );
  expect(res.status).toBe(202);
}

beforeAll(async () => {
  env.MCP_ENABLED = "1";
  env.GITHUB_WEBHOOK_SECRET = secret;
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    {
      id: "project-review",
      token_sha256: await sha256Hex(reader),
      projects: ["quartetto", "game"],
      review_read_projects: ["quartetto", "forbidden"],
      expires_at,
    },
    {
      id: "ordinary",
      token_sha256: await sha256Hex(ordinary),
      projects: ["quartetto"],
      expires_at,
    },
    {
      id: "other-review",
      token_sha256: await sha256Hex(foreign),
      projects: ["game"],
      review_read_projects: ["game"],
      expires_at,
    },
  ]);
  await env.DB.prepare("UPDATE projects SET repo='example/game' WHERE id='game'").run();
});

it("keeps review tools default-deny and restricts the grant to the intersection of exact projects", async () => {
  expect((await rpc("tools/list")).result?.tools).toContainEqual(
    expect.objectContaining({
      name: "get_pr_check_status",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),
  );
  expect((await rpc("tools/list", {}, ordinary)).result?.tools).not.toContainEqual(
    expect.objectContaining({ name: "get_pr_check_status" }),
  );
  expect(
    await invoke("list_project_reviews", { project_id: "quartetto" }, ordinary),
  ).toHaveProperty("error.code", -32001);
  expect(await invoke("list_project_reviews", { project_id: "game" })).toHaveProperty(
    "error.code",
    -32001,
  );
  expect(await invoke("list_project_reviews", { project_id: "forbidden" })).toHaveProperty(
    "error.code",
    -32001,
  );
  expect(await invoke("list_project_reviews", { project_id: "quartetto" }, foreign)).toHaveProperty(
    "error.code",
    -32001,
  );
  expect(
    await invoke("get_pr_check_status", {
      project_id: "quartetto",
      pr_number: 7,
      expected_head_sha: "1234567",
    }),
  ).toHaveProperty("error.code", -32602);
});

it("reads actual GitHub webhook state only for the current observed full head, without check logs, titles or URLs", async () => {
  const pull = (action: string, sha: string, repo = "example/quartetto") =>
    webhook("pull_request", {
      action,
      repository: { full_name: repo },
      pull_request: {
        number: 7,
        title: noLeak,
        body: noLeak,
        html_url: `https://secret.example/${noLeak}`,
        head: { sha, ref: "feature" },
        draft: false,
      },
    });
  const check = (sha: string, repo = "example/quartetto", conclusion = "success") =>
    webhook("check_run", {
      action: "completed",
      repository: { full_name: repo },
      check_run: {
        name: "verify",
        status: "completed",
        conclusion,
        head_sha: sha,
        details_url: `https://secret.example/${noLeak}`,
        check_suite: { head_branch: `verify/${sha.slice(0, 12)}` },
        output: { title: noLeak, summary: noLeak, text: noLeak },
      },
    });
  await pull("opened", sha1);
  await pull("opened", sha2, "example/game");
  await check(sha1);
  await check(sha2, "example/game");
  const ci = (head_sha: string, conclusion: string) =>
    webhook("check_suite", {
      action: "completed",
      repository: { full_name: "example/quartetto" },
      check_suite: { head_sha, conclusion, pull_requests: [{ number: 7 }] },
    });
  await ci(sha1, "success");
  const args = { project_id: "quartetto", pr_number: 7 };
  const fresh = await invoke("get_pr_check_status", { ...args, expected_head_sha: sha1 });
  expect(fresh.result?.structuredContent).toMatchObject({
    head_sha: sha1,
    expected_head_matches: true,
    verification: { status: "passed" },
    pr_ci: { status: "passed", checked_at: expect.any(String) },
  });
  expect(JSON.stringify(fresh)).not.toContain(noLeak);
  await pull("synchronize", sha2);
  await check(sha1, "example/quartetto", "failure");
  await ci(sha1, "failure");
  expect(
    (await invoke("get_pr_check_status", { ...args, expected_head_sha: sha1 })).result
      ?.structuredContent,
  ).toMatchObject({
    head_sha: sha2,
    expected_head_matches: false,
    verification: { status: "unknown", checked_at: null },
    pr_ci: { status: "unknown", checked_at: null },
  });
  expect((await invoke("get_pr_check_status", args)).result?.structuredContent).toMatchObject({
    verification: { status: "unknown", checked_at: null },
    pr_ci: { status: "unknown", checked_at: null },
  });
  await check(sha2, "example/quartetto", "failure");
  expect((await invoke("get_pr_check_status", args)).result?.structuredContent).toMatchObject({
    verification: { status: "failed" },
  });
  const list = await invoke("list_project_reviews", { project_id: "quartetto" });
  expect(list.result?.structuredContent).toMatchObject({
    reviews: [{ pr_number: 7, head_sha: sha2 }],
  });
  expect(JSON.stringify(list)).not.toContain(noLeak);
  expect(JSON.stringify(list)).not.toContain("example/game");
});

it("reports the latest attempt on retry even when both starts share a timestamp", async () => {
  const first = "review-retry-first";
  const created = await call("starts", { ...input, request_id: first }, "dot");
  expect(created.status).toBe(200);
  const args = { project_id: "quartetto", task_id: created.body.task_id };
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE worker_starts SET status='failed',result=?,created_at=?,updated_at=? WHERE request_id=?",
    ).bind(JSON.stringify({ status: "blocked", summary: noLeak }), stamp, stamp, first),
    env.DB.prepare(
      `INSERT INTO worker_starts(request_id,task_id,input,status,created_at,updated_at)
       SELECT 'review-retry-next',task_id,input,'queued',created_at,created_at
       FROM worker_starts WHERE request_id=?`,
    ).bind(first),
  ]);
  const metadata = await invoke("get_task_result_metadata", args);
  expect(metadata.result?.structuredContent).toMatchObject({
    worker_result: { worker_status: "queued", report_status: null },
    artifacts: [],
  });
  expect(JSON.stringify(metadata)).not.toContain(noLeak);
});

it("exposes only task-local deliverable evidence and bounded permitted activity types", async () => {
  const request_id = "review-fixture-start";
  const created = await call("starts", { ...input, request_id }, "dot");
  expect(created.status).toBe(200);
  const task = created.body.task_id;
  const claimed = (await call(`${runner}${request_id}/claim`, {}, "relay")).body.start;
  const lease = claimed.lease_id;
  const report = await call(
    `${runner}${request_id}/report`,
    {
      lease_id: lease,
      version: claimed.version,
      status: "finished",
      result: {
        lease_id: lease,
        task_id: task,
        status: "done",
        summary: noLeak,
        artifacts: [{ kind: "doc", ref: noLeak }],
      },
    },
    "relay",
  );
  expect(report.status).toBe(200);
  const activity = await invoke("list_task_activity", {
    project_id: "quartetto",
    task_id: task,
    limit: 1,
  });
  expect(activity.result?.structuredContent).toMatchObject({
    activity: [{ event_seq: expect.any(Number) }],
    next_before_event_seq: expect.any(Number),
  });
  const seq = activity.result?.structuredContent?.next_before_event_seq as number;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO artifacts (id,task_id,lease_id,kind,ref,state,data,created_at,updated_at)
      VALUES ('current-artifact',?,?,'doc',?,?,'{}',?,?)`).bind(
      task,
      lease,
      `https://file.example/${noLeak}`,
      noLeak,
      new Date().toISOString(),
      new Date().toISOString(),
    ),
    env.DB.prepare(`INSERT INTO artifacts (id,task_id,kind,ref,state,data,created_at,updated_at)
      VALUES ('old-artifact',?,'commit',?,NULL,'{}',?,?)`).bind(
      task,
      `https://github.example/base/${noLeak}`,
      stamp,
      stamp,
    ),
    env.DB.prepare(`INSERT INTO artifacts (id,task_id,lease_id,kind,ref,data,created_at,updated_at)
      VALUES ('private-report',?,?,'worker_text','private-report',?,?,?)`).bind(
      task,
      lease,
      JSON.stringify({ text: noLeak }),
      stamp,
      stamp,
    ),
    env.DB.prepare(`INSERT INTO artifacts (id,task_id,kind,ref,state,data,created_at,updated_at)
      VALUES ('custom-artifact',?,?,'custom-ref','done','{}',?,?)`).bind(
      task,
      `https://file.example/${noLeak}`,
      stamp,
      stamp,
    ),
    env.DB.prepare(
      `INSERT INTO events(task_id,lease_id,type,payload,created_at) VALUES (?,?,'other.private',?,?)`,
    ).bind(task, lease, JSON.stringify({ secret: noLeak }), stamp),
  ]);
  const history = await invoke("list_task_activity", {
    project_id: "quartetto",
    task_id: task,
    limit: 2,
    before_event_seq: seq,
  });
  expect(JSON.stringify(history)).not.toContain("other.private");
  const metadata = await invoke("get_task_result_metadata", {
    project_id: "quartetto",
    task_id: task,
  });
  expect(metadata.result?.structuredContent).toMatchObject({
    worker_result: { worker_status: "finished", report_status: "done" },
    artifacts: [
      { artifact_id: "current-artifact", kind: "doc", state: null, association: "current_lease" },
      { artifact_id: "old-artifact", kind: "commit", association: "task_history" },
    ],
  });
  expect(JSON.stringify(metadata)).not.toContain(noLeak);
  const listed = await invoke("list_task_artifacts", { project_id: "quartetto", task_id: task });
  expect(listed.result?.structuredContent?.artifacts).toContainEqual(
    expect.objectContaining({ kind: "worker_text" }),
  );
  expect(listed.result?.structuredContent?.artifacts).toContainEqual(
    expect.objectContaining({ id: "current-artifact", kind: "doc", state: null }),
  );
  expect(listed.result?.structuredContent?.artifacts).toContainEqual(
    expect.objectContaining({ id: "custom-artifact", kind: "other", state: "done" }),
  );
  expect(JSON.stringify(listed)).not.toContain(noLeak);
  expect(JSON.stringify(history)).not.toContain(noLeak);
  expect(
    await invoke("get_task_result_metadata", { project_id: "game", task_id: task }, foreign),
  ).toHaveProperty("result.isError", true);
});

it("intersects the OAuth review scope with operator policy and token project scopes", async () => {
  const issuer = "https://review-issuer.example.org";
  const resource = "https://review-hub.example.org/mcp";
  const jwks = "https://review-issuer.example.org/keys";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "review-key" };
  const network = vi.fn((url: URL | string) => {
    expect(String(url)).toBe(jwks);
    return Promise.resolve(Response.json({ keys: [key] }));
  });
  vi.stubGlobal("fetch", network);
  try {
    const bindings = {
      ...env,
      MCP_EVENTS_CLIENTS: undefined,
      MCP_EVENTS_OAUTH: JSON.stringify({
        issuer,
        resource,
        jwks_uri: jwks,
        subjects: [
          { sub: "operator", projects: ["quartetto", "game"], review_read_projects: ["quartetto"] },
          { sub: "ordinary", projects: ["quartetto"] },
        ],
      }),
    };
    const request = async (sub: string, scope: string, project_id: string) => {
      const jwt = await new SignJWT({ scope })
        .setProtectedHeader({ alg: "RS256", kid: key.kid })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      const response = await app.fetch(
        new Request(resource, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${jwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "list_project_reviews",
              arguments: { project_id },
            },
          }),
        }),
        bindings,
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const scope = "quartetto:read quartetto:project:quartetto quartetto:project:game";
    expect(await request("operator", scope, "quartetto")).toHaveProperty("error.code", -32001);
    expect(await request("ordinary", `${scope} quartetto:review:read`, "quartetto")).toHaveProperty(
      "error.code",
      -32001,
    );
    expect(await request("operator", `${scope} quartetto:review:read`, "game")).toHaveProperty(
      "error.code",
      -32001,
    );
    expect(await request("operator", `${scope} quartetto:review:read`, "quartetto")).toHaveProperty(
      "result.structuredContent.reviews",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
