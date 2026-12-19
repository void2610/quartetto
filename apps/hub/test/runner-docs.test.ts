import { parseQtReport } from "@quartetto/core/pure/report";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { call, env, input, runner } from "./runner-fixture.js";

async function start(requestId: string, goal = input.goal) {
  const queued = await call("starts", { ...input, request_id: requestId, goal }, "dot");
  expect(queued.status).toBe(200);
  const claimed = await call(`${runner}${requestId}/claim`, {}, "relay");
  const { lease_id, version } = claimed.body.start;
  const task_id = queued.body.task_id;
  const finish = (artifacts: unknown[], confirmedVersion = version, text_artifact?: string) =>
    call(
      `${runner}${requestId}/report`,
      {
        lease_id,
        version: confirmedVersion,
        status: "finished",
        result: {
          lease_id,
          task_id,
          status: "done",
          summary: "Report ready",
          artifacts,
          text_artifact,
        },
      },
      "relay",
    );
  const artifacts = () =>
    env.DB.prepare("SELECT kind,ref,lease_id FROM artifacts WHERE task_id=?").bind(task_id).all();
  return { task_id, lease_id, version, finish, artifacts };
}

it("attaches a genuine explicit document before committing a compatible Runner terminal report", async () => {
  const run = await start("report-doc");
  const doc = { kind: "doc", ref: "https://claude.ai/artifact/testingProofAlpha" };
  expect((await run.finish([doc], run.version + 1)).status).toBe(409);
  expect((await run.artifacts()).results).toEqual([]);
  const text = `\`\`\`qt-report
${JSON.stringify({ lease_id: run.lease_id, task_id: run.task_id, status: "done", summary: "Report ready", artifacts: [doc, doc] })}
\`\`\``;
  const report = parseQtReport(text);
  if (!report) throw new Error("Expected a valid Worker report");
  expect(report.artifacts).toEqual([doc, doc]);
  expect((await run.finish([...report.artifacts, { kind: "doc", ref: null }])).status).toBe(200);
  expect((await run.artifacts()).results).toEqual([{ ...doc, lease_id: run.lease_id }]);
  expect((await call(`tasks/${run.task_id}`)).body.status).toBe("done");
  const token = "y".repeat(43);
  const response = await createApp().request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_task_artifacts",
          arguments: { project_id: "quartetto", task_id: run.task_id },
        },
      }),
    },
    {
      ...env,
      MCP_ENABLED: "1",
      MCP_EVENTS_CLIENTS: JSON.stringify([
        {
          id: "artifact-reader",
          token_sha256: await sha256Hex(token),
          projects: ["quartetto"],
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ]),
    },
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain(doc.ref);
  expect(JSON.parse(body).result.structuredContent.artifacts).toEqual([
    { id: expect.any(String), kind: "doc", state: null, updated_at: expect.any(String) },
  ]);
  expect((await run.finish([doc])).status).toBe(409);
  expect((await run.artifacts()).results).toHaveLength(1);
});

it("validates a single private text artifact by UTF-8 size and plain-text content", async () => {
  const lease_id = "lse_0000000000000001";
  const task_id = "tsk_0000000000000001";
  const report = (text_artifact: unknown) =>
    parseQtReport(
      `\`\`\`qt-report\n${JSON.stringify({ lease_id, task_id, status: "done", summary: "report", text_artifact })}\n\`\`\``,
    );
  expect(report("🍎".repeat(1024))?.text_artifact).toHaveLength(2048);
  for (const invalid of ["🍎".repeat(1025), ["first", "second"], "   ", "\u0000", "\ud800"]) {
    expect(report(invalid)?.text_artifact).toBeUndefined();
  }
});

it("does not promote a baseline, unknown, invalid, or other task's reported URL", async () => {
  const commit =
    "https://github.com/example/quartetto/commit/f705ce5b9e0f30f0bae16130cc56dd80aee50bbd";
  const citedDoc = "https://muse.ai/files/1/2/aaa/input-report.html";
  const otherTask = await call("tasks", { project_id: "game", title: "A prior task" });
  const otherDoc = "https://claude.ai/artifact/previousReport";
  expect(
    (
      await call(
        "artifacts",
        { task_id: otherTask.body.id, kind: "doc", ref: otherDoc },
        "hub",
        "PUT",
      )
    ).status,
  ).toBe(200);
  const run = await start("report-invalid-docs", `Verify ${commit}; cite ${citedDoc}`);
  const bogus = [
    { kind: "url", ref: commit },
    { kind: "doc", ref: commit },
    { kind: "doc", ref: citedDoc },
    { kind: "doc", ref: otherDoc },
    { kind: "doc", ref: "https://example.com/unverified" },
    { kind: "doc", ref: "https://claude.ai@127.0.0.1/artifact/example" },
    { kind: "doc", ref: "https://claude.ai/artifact/unknown?signature=secret" },
    { kind: "doc", ref: "https://claude.ai/" },
    { kind: "doc", ref: "https://claude.ai/redirect/https://example.com/proof" },
    { kind: "doc", ref: "https://muse.ai/files/1/2/../../../api/private.json" },
    { kind: "pr", ref: "https://github.com/example/quartetto/pull/7" },
  ];
  expect((await run.finish(bogus)).status).toBe(200);
  expect((await run.artifacts()).results).toEqual([]);
  expect((await call(`tasks/${run.task_id}`)).body.status).toBe("interrupted");
  expect(
    await env.DB.prepare("SELECT task_id FROM artifacts WHERE ref=?")
      .bind(otherDoc)
      .first("task_id"),
  ).toBe(otherTask.body.id);
});

it("still requires normal PR review even when a terminal report attaches a fresh document", async () => {
  const run = await start("report-doc-with-pr");
  const ref = "https://github.com/example/quartetto/pull/24";
  expect(
    (
      await call(
        "artifacts",
        {
          task_id: run.task_id,
          lease_id: run.lease_id,
          kind: "pr",
          ref,
          state: "open",
        },
        "hub",
        "PUT",
      )
    ).status,
  ).toBe(200);
  const doc = { kind: "doc", ref: "https://muse.ai/files/1/2/sample/fresh-run-verification.html" };
  expect((await run.finish([doc])).status).toBe(200);
  expect((await call(`tasks/${run.task_id}`)).body.status).toBe("review");
  expect((await run.artifacts()).results).toEqual(
    expect.arrayContaining([{ ...doc, lease_id: run.lease_id }]),
  );
});

it("does not let a private text artifact bypass an open PR review", async () => {
  const run = await start("report-private-text-with-pr");
  expect(
    (
      await call(
        "artifacts",
        {
          task_id: run.task_id,
          lease_id: run.lease_id,
          kind: "pr",
          ref: "https://github.com/example/quartetto/pull/29",
          state: "open",
        },
        "hub",
        "PUT",
      )
    ).status,
  ).toBe(200);
  expect((await run.finish([], run.version, "Private plain-text evidence")).status).toBe(200);
  expect((await call(`tasks/${run.task_id}`)).body.status).toBe("review");
  expect((await run.artifacts()).results).toEqual(
    expect.arrayContaining([
      { kind: "worker_text", ref: expect.stringMatching(/^art_/), lease_id: run.lease_id },
    ]),
  );
});
