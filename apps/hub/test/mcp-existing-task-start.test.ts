import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { externalStartId } from "../src/external-clients.js";
import { call, env, input, runner } from "./runner-fixture.js";

it("starts one exact owned existing task and rejects foreign, REST, stale and revoked work", async () => {
  const app = createApp();
  const pair = await generateKeyPair("ES256");
  const resource = "https://owned-run.example.com/mcp";
  const issuer = "https://owned-identity.example.net";
  const jwks = "https://owned-identity.example.net/jwks";
  const member = {
    projects: ["quartetto", "game"],
    start_client_id: "existing-allowed",
    task_write_projects: ["quartetto", "game"],
    existing_task_start_projects: ["quartetto"],
    run_permissions: ["read", "reuse"],
  };
  const config = {
    issuer,
    resource,
    jwks_uri: jwks,
    subjects: [
      { sub: "owner", ...member },
      { sub: "other", ...member },
    ],
  };
  const secured = {
    ...env,
    MCP_ENABLED: "1",
    MCP_EVENTS_OAUTH: JSON.stringify(config),
    EXTERNAL_START_CLIENTS: JSON.stringify([
      {
        id: "existing-allowed",
        token_sha256: "a".repeat(64),
        projects: ["quartetto", "game"],
        kinds: ["codex"],
        expires_at: new Date(Date.now() + 1_000_000).toISOString(),
      },
    ]),
  };
  const scope =
    "quartetto:read quartetto:start quartetto:task-write quartetto:run:read quartetto:run:reuse quartetto:project:quartetto quartetto:project:game";
  const sign = (sub = "owner", attach = true) =>
    new SignJWT({
      sub,
      aud: resource,
      iss: issuer,
      scope: scope + (attach ? " quartetto:start:existing-task" : ""),
    })
      .setProtectedHeader({ alg: "ES256", kid: "owned-key" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(pair.privateKey);
  const bearer = await sign();
  const other = await sign("other");
  const noAttach = await sign("owner", false);
  const key = await exportJWK(pair.publicKey);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (uri: unknown) => {
      expect(String(uri)).toBe(jwks);
      return Response.json({ keys: [{ ...key, kid: "owned-key", alg: "ES256", use: "sig" }] });
    }),
  );
  const tool = async (name: string, args: unknown, token = bearer) => {
    const response = await app.fetch(
      new Request(resource, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      secured,
    );
    return response.json() as Promise<{
      result: {
        structuredContent: {
          task_id: string;
          updated_at: string;
          status: string;
          lease_id: string;
        };
      };
      error?: { code: number; data?: { code: string } };
    }>;
  };
  const relay = async (path: string, body?: object) => {
    const res = await app.request(
      `/v1/${runner}${path}`,
      {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer relay", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      secured,
    );
    return res.json() as Promise<{
      start: { task_id: string; lease_id: string; version: number } | null;
    }>;
  };
  const create = async (id: string) =>
    (
      await tool("create_task", {
        project_id: "quartetto",
        request_id: id,
        title: "元の題名",
      })
    ).result.structuredContent;
  const payload = (row: { task_id: string; updated_at: string }, receipt: string, req: string) => ({
    ...input,
    kind: "codex",
    request_id: req,
    task_id: row.task_id,
    creation_request_id: receipt,
    original_task_title: "元の題名",
    expected_updated_at: row.updated_at,
  });
  const submit = "submit_worker_start_for_task";
  try {
    const task = await create("created");
    const renamed = (
      await tool("update_task", {
        project_id: "quartetto",
        request_id: "rename",
        task_id: task.task_id,
        expected_updated_at: task.updated_at,
        title: "現在の題名",
      })
    ).result.structuredContent;
    const arg = { ...payload(renamed, "created", "attach"), host_id: "mac-a" };
    expect((await tool(submit, arg, noAttach)).error?.code).toBe(-32001);
    expect((await tool(submit, arg, other)).error?.data?.code).toBe("not_found");
    expect((await tool(submit, { ...arg, creation_request_id: "rename" })).error?.data?.code).toBe(
      "not_found",
    );
    expect((await tool(submit, { ...arg, project_id: "game" })).error?.code).toBe(-32001);
    const unrelated = await call("tasks", { project_id: "quartetto", title: "REST" });
    expect((await tool(submit, { ...arg, task_id: unrelated.body.id })).error?.data?.code).toBe(
      "not_found",
    );
    expect((await tool(submit, arg)).result.structuredContent.status).toBe("pending");
    expect((await tool(submit, arg)).result.structuredContent.status).toBe("pending");
    expect((await tool(submit, { ...arg, goal: "different" })).error?.data?.code).toBe(
      "already_exists",
    );
    expect(
      (await tool("submit_worker_start", { ...input, request_id: "attach", kind: "codex" })).error
        ?.data?.code,
    ).toBe("not_found");

    const id = await externalStartId("existing-allowed", arg.request_id);
    await relay("poll");
    const accepted = (
      await tool("get_worker_start", { project_id: "quartetto", request_id: "attach" })
    ).result.structuredContent;
    expect(accepted).toMatchObject({ status: "accepted", task_id: task.task_id });
    await tool(submit, { ...arg, request_id: "duplicate-task" });
    await relay("poll");
    expect(
      (await tool("get_worker_start", { project_id: "quartetto", request_id: "duplicate-task" }))
        .result.structuredContent.status,
    ).toBe("refused");
    const run = (await relay(`${id}/claim`, {})).start;
    expect(run?.task_id).toBe(task.task_id);
    expect(
      (await tool("get_worker_start", { project_id: "quartetto", request_id: "attach" })).result
        .structuredContent,
    ).toMatchObject({ requested_host_id: "mac-a", host_confirmed: true });
    expect(
      (await tool("get_worker_run", { project_id: "quartetto", request_id: "attach" })).result
        .structuredContent.lease_id,
    ).toBe(run?.lease_id);
    expect((await call(`tasks/${task.task_id}`)).body.title).toBe("現在の題名");
    await relay(`${id}/report`, {
      status: "failed",
      reason: "fixture",
      lease_id: run?.lease_id,
      version: run?.version,
    });

    const firstSource = await create("source-created");
    await tool(submit, payload(firstSource, "source-created", "reuse-source"));
    await relay("poll");
    const source = await externalStartId("existing-allowed", "reuse-source");
    const sourceRun = (await relay(`${source}/claim`, {})).start;
    if (!sourceRun) throw new Error("source reservation missing");
    expect(sourceRun.task_id).toBe(firstSource.task_id);
    const dest = await create("reuse-created");
    const reuse = "reuse_worker_run";
    const from = {
      ...payload(dest, "reuse-created", "reuse-target"),
      source_request_id: "reuse-source",
      source_lease_id: sourceRun.lease_id,
      source_version: sourceRun.version,
    };
    expect((await tool(reuse, from)).error?.data?.code).toBe("stale_base");
    await relay(`${source}/report`, {
      status: "finished",
      lease_id: sourceRun.lease_id,
      version: sourceRun.version,
      result: { status: "done", lease_id: sourceRun.lease_id, task_id: sourceRun.task_id },
    });
    const seen = (
      await tool("get_worker_run", { project_id: "quartetto", request_id: "reuse-source" })
    ).result.structuredContent as { status: string; version?: number };
    expect(seen.status).toBe("finished");
    const exact = { ...from, source_version: seen.version, host_id: "mac-a" };
    expect((await tool(reuse, { ...exact, host_id: "other" })).error?.data?.code).toBe(
      "stale_base",
    );
    expect((await tool(reuse, { ...exact, source_lease_id: "unrelated" })).error?.data?.code).toBe(
      "stale_base",
    );
    expect(
      (
        await tool(reuse, {
          ...exact,
          task_id: firstSource.task_id,
          creation_request_id: "source-created",
        })
      ).error?.data?.code,
    ).toBe("stale_base");
    expect((await tool(reuse, exact, other)).error?.data?.code).toBe("not_found");
    const foreignDest = (
      await tool(
        "create_task",
        {
          project_id: "quartetto",
          request_id: "foreign-created",
          title: "元の題名",
        },
        other,
      )
    ).result.structuredContent;
    expect(
      (
        await tool(
          reuse,
          {
            ...exact,
            ...payload(foreignDest, "foreign-created", "foreign-source"),
          },
          other,
        )
      ).error?.data?.code,
    ).toBe("not_found");

    expect((await tool(reuse, exact)).result.structuredContent.status).toBe("pending");
    expect((await tool(reuse, exact)).result.structuredContent.status).toBe("pending");
    await relay("poll");
    const targetKey = await externalStartId("existing-allowed", "reuse-target");
    const next = (await relay(`${targetKey}/claim`, {})).start;
    expect(next).toMatchObject({
      task_id: dest.task_id,
      previous: {
        request_id: source,
        task_id: firstSource.task_id,
        lease_id: sourceRun.lease_id,
      },
    });
    await relay(`${targetKey}/report`, {
      status: "failed",
      reason: "fixture",
      lease_id: next?.lease_id,
      version: next?.version,
    });
    const noMore = await create("reuse-duplicate-created");
    expect(
      (
        await tool(reuse, {
          ...exact,
          ...payload(noMore, "reuse-duplicate-created", "reuse-duplicate"),
        })
      ).result.structuredContent.status,
    ).toBe("pending");
    await relay("poll");
    expect(
      (await tool("get_worker_start", { project_id: "quartetto", request_id: "reuse-duplicate" }))
        .result.structuredContent.status,
    ).toBe("refused");

    const stale = await create("stale-created");
    await tool(submit, payload(stale, "stale-created", "stale"));
    await relay("poll");
    expect(
      (await call(`tasks/${stale.task_id}`, { title: "changed" }, "hub", "PATCH")).status,
    ).toBe(200);
    const staleID = await externalStartId("existing-allowed", "stale");
    expect((await relay(`${staleID}/claim`, {})).start).toBeNull();

    const revoked = await create("revoked-created");
    await tool(submit, payload(revoked, "revoked-created", "revoked"));
    await relay("poll");
    secured.MCP_EVENTS_OAUTH = JSON.stringify({
      ...config,
      subjects: [{ sub: "owner", ...member, existing_task_start_projects: undefined }],
    });
    const revokedID = await externalStartId("existing-allowed", "revoked");
    expect((await relay(`${revokedID}/claim`, {})).start).toBeNull();
    expect((await call(`starts/${revokedID}`)).body.reason).toBe(
      "existing_task_start_not_permitted",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
