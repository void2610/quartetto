import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { taskQueries } from "../src/console-tasks.js";
import { call, env, fakeMuse, input, runner, withRunner } from "./runner-fixture.js";

it("Muse のエージェントの SSH 設定を Runner の作業ホストと取り違えない", async () => {
  await env.DB.prepare(
    "UPDATE agents SET config=json_set(config,'$.ssh_host','muse-control') WHERE id='muse'",
  ).run();
  try {
    await withRunner(input, async ({ home, conductor, poll, faults }) => {
      await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
      faults.muse = true;
      const start = await conductor("start", {
        project_id: "quartetto",
        agent_id: "muse",
        host_id: "mac-a",
        goal: "操作と作業の割り当てを確認",
        acceptance: ["確認"],
      });
      expect(start.lease).toMatchObject({ host_id: "mac-a" });
      await poll();
      const status = (await call(`starts/${start.request_id}`)).body;
      expect(status, status.reason).toMatchObject({ status: "running" });
      expect(await readFile(join(home, "operations"), "utf8")).toBe("submit\n");
      await conductor("cancel", { lease_id: start.lease.id });
      await poll();
      await writeFile(join(home, "stopped"), "");
      await poll();
    });
  } finally {
    await env.DB.prepare(
      "UPDATE agents SET config=json_remove(config,'$.ssh_host') WHERE id='muse'",
    ).run();
  }
}, 30000);

it("操作先の設定を失った Runner は未起動の予約を返し、実行中の担当は復旧まで保持する", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    const job = { project_id: "quartetto", agent_id: "muse", goal: "調査", acceptance: ["確認"] };
    const unavailable = await conductor("start", job, "unavailable");
    const key = `starts/${unavailable.request_id}`;
    expect((await call(`${runner}poll?kinds=codex`)).body.queued).not.toContain(
      unavailable.request_id,
    );
    expect((await call(key)).body.status).toBe("queued");
    await poll();
    expect((await call(key)).body).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("muse"),
    });
    expect((await call(`leases/${unavailable.lease.id}`)).body.status).toBe("released");

    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    const start = await conductor("start", job, "restored");
    const status = async () => (await call(`starts/${start.request_id}`)).body;
    await poll();
    expect((await status()).status).toBe("running");
    faults.muse = false;
    await poll();
    const held = await status();
    expect(held).toMatchObject({ status: "held", reason: expect.stringContaining("muse") });
    expect((await call(`leases/${start.lease.id}`)).body.status).toBe("active");
    await poll();
    expect((await status()).version).toBe(held.version);
    faults.muse = true;
    await poll();
    expect((await status()).status).toBe("running");
    expect(await readFile(join(home, "operations"), "utf8")).toBe("submit\nstatus\n");
    await conductor("cancel", { lease_id: start.lease.id });
    await poll();
    await writeFile(join(home, "stopped"), "");
    await poll();
    expect((await call(`leases/${start.lease.id}`)).body.status).toBe("released");
  });
}, 30000);

it("一時停止の確認より先に届いた指示は同じ Muse が止まってから渡す", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    faults.loseDelivery = false;
    const start = await conductor(
      "start",
      { project_id: "quartetto", agent_id: "muse", goal: "中断の確認", acceptance: ["確認"] },
      "interrupt-example",
    );
    const lease_id = start.lease.id;
    await poll();
    const key = `starts/${start.request_id}`;
    expect((await call(`${key}/control`, { lease_id, action: "interrupt" })).body).toMatchObject({
      control: "interrupt",
    });
    await poll();
    expect(
      await conductor("send", { lease_id, text: "続けてください" }, "resume-example"),
    ).toMatchObject({ ok: true });
    await poll();
    expect(await readFile(join(home, "operations"), "utf8")).toBe(
      "submit\nstatus\ncancel\nstatus\n",
    );
    await writeFile(join(home, "stopped"), "");
    await poll();
    expect((await call(key)).body).toMatchObject({ status: "held", result: { interrupted: true } });
    expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
    await rm(join(home, "stopped"));
    await poll();
    expect((await call(key)).body).toMatchObject({ status: "running", control: null });
    await poll();
    expect(await conductor("status", { lease_id })).toMatchObject({
      state: "finished",
      report: { summary: "続けてください" },
    });
    expect(await readFile(join(home, "operations"), "utf8")).toBe(
      "submit\nstatus\ncancel\nstatus\nstatus\nstatus\nreply\nstatus\narchive\n",
    );
  });
}, 30000);

it("Conductor の予約を一度だけ取得し、起動前に取り消したタスクを再依頼できる", async () => {
  await withRunner(input, async ({ conductor }) => {
    const task = (await call("tasks", { project_id: "quartetto", title: "指示書の確認" })).body;
    const params = {
      task_id: task.id,
      project_id: "quartetto",
      agent_id: "claude-api",
      provider_id: "provider-b",
      host_id: "mac-a",
      goal: "調査",
      acceptance: ["結果"],
      constraints: ["制約"],
      extra: "補足",
      work_kind: "research",
      branch: "sample",
    };
    const first = await conductor("start", params, "dispatch-example");
    expect(first).toMatchObject({
      runner_status: "queued",
      lease: { task_id: task.id, status: "active" },
    });
    const current = `starts/${first.request_id}`;
    expect((await call(current, undefined, "dot")).status).toBe(404);
    expect((await call(current)).body.input).toMatchObject({
      kind: "claude-api",
      provider_id: "provider-b",
      branch: "sample",
      extra: "補足",
      constraints: ["制約"],
    });
    expect(await conductor("start", params, "dispatch-example")).toMatchObject({
      lease: { id: first.lease.id },
    });
    expect(
      (await call(`${current}/control`, { action: "cancel", lease_id: first.lease.id }, "dot"))
        .status,
    ).toBe(401);
    expect((await conductor("status", { lease_id: first.lease.id })).runner_status).toBe("queued");
    expect(await conductor("cancel", { lease_id: first.lease.id })).toMatchObject({
      pending: false,
      lease: { status: "released" },
    });
    expect((await call(`tasks/${task.id}`)).body.status).not.toBe("cancelled");
    const second = await conductor("start", params, "dispatch-retry");
    expect(second).toMatchObject({ runner_status: "queued" });
    expect((await call(current)).body).toMatchObject({ status: "failed", reason: "cancelled" });
    expect((await taskQueries(env.DB).task(task.id)).start?.status).toBe("queued");
    const take = () => call(`${runner}${second.request_id}/claim?kinds=claude-api`, {}, "relay");
    expect(
      (await call(`${runner}${second.request_id}/claim?kinds=codex`, {}, "relay")).body.start,
    ).toBeNull();
    const taken = await Promise.all([take(), take()]);
    expect(taken.filter((r) => r.body.start)).toHaveLength(1);
    const lease_id = second.lease.id;
    const branch = await conductor("set_branch", { lease_id, branch: "changed" });
    expect(branch.lease.external_ref.brief_branch).toBe("changed");
    const report = `${runner}${second.request_id}/report`;
    expect(
      (
        await call(
          report,
          { lease_id, version: 0, status: "running", external_ref: { run_dir: "sample" } },
          "relay",
        )
      ).status,
    ).toBe(409);
    const running = await call(
      report,
      {
        lease_id,
        version: 1,
        status: "running",
        external_ref: { run_dir: "sample", brief_branch: "sample" },
      },
      "relay",
    );
    expect(running.body.external_ref.brief_branch).toBe("changed");
    expect(await conductor("cancel", { lease_id })).toMatchObject({
      pending: true,
      lease: { status: "active" },
    });
    expect(
      (
        await call(`leases/${lease_id}/instructions`, {
          task_id: task.id,
          request_id: "late",
          text: "遅い指示",
        })
      ).status,
    ).toBe(409);
    expect(await conductor("status", { lease_id })).toMatchObject({
      runner_control: "cancel",
      state: "working",
    });
    expect(
      (await call(report, { lease_id, version: 3, status: "failed", reason: "cancelled" }, "relay"))
        .status,
    ).toBe(200);
    expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
  });
}, 30000);

it("Conductor から Runner に起動と再割り当てを頼み、会話だけを引き継ぐ", async () => {
  await withRunner(input, async ({ home, conductor, poll }) => {
    await writeFile(
      join(home, ".local/bin/qt-test-codex"),
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo exec; exit 0; fi
echo '{"type":"thread.started","thread_id":"runner-session"}'
if [ "$2" = resume ]; then
  [ "$3" = runner-session ] || exit 82
  echo resume >> "$HOME/turns"
else
  echo start >> "$HOME/turns"
fi
cat > "$HOME/brief"
lease=$(sed -n '1s/^QT-LEASE: //p' "$HOME/brief")
task=$(sed -n '2s/^QT-TASK: //p' "$HOME/brief")
while [ "$1" != "-o" ] && [ "$#" -gt 0 ]; do shift; done
printf 'qt-report\\n{"lease_id":"%s","task_id":"%s","status":"done","summary":"確認","questions":[],"artifacts":[]}\\n' "$lease" "$task" > "$2"
`,
      { mode: 0o700 },
    );
    const params = {
      project_id: "quartetto",
      agent_id: "codex",
      goal: "初回",
      acceptance: ["確認"],
      constraints: ["作業条件"],
      extra: "追加情報",
    };
    const first = await conductor("start", params, "runner-one");
    expect(first).toMatchObject({ runner_status: "queued" });
    await poll();
    const lease_id = first.lease.id;
    const closed = await conductor("close", { lease_id });
    expect(closed).toMatchObject({ pending: true, lease: { status: "active" } });
    await poll();
    expect(await conductor("status", { lease_id })).toMatchObject({
      state: "finished",
      lease_released: true,
    });
    const second = await conductor(
      "assign",
      { ...params, from_lease_id: lease_id, goal: "続き" },
      "runner-two",
    );
    expect(second).toMatchObject({ runner_status: "queued" });
    expect(second.lease.task_id).not.toBe(first.lease.task_id);
    await poll();
    await poll();
    expect(await conductor("status", { lease_id: second.lease.id })).toMatchObject({
      state: "finished",
      lease_released: true,
    });
    expect(await readFile(join(home, "turns"), "utf8")).toBe("start\nresume\n");
    for (const [item, goal] of [
      [first, "初回"],
      [second, "続き"],
    ] as const) {
      const brief = await readFile(
        join(home, ".local/share/quartetto/codex", item.lease.id, "brief.txt"),
        "utf8",
      );
      expect(brief).toContain(`QT-TASK: ${item.lease.task_id}`);
      for (const text of [goal, "作業条件", "追加情報"]) expect(brief).toContain(text);
    }
    expect(
      (
        await conductor(
          "assign",
          { ...params, from_lease_id: lease_id, goal: "二重" },
          "runner-three",
        )
      ).error,
    ).toBeTruthy();
  });
}, 30000);

it("ホストを使わない Muse も Runner が所有し、Conductor からの指示を同じ会話に渡す", async () => {
  await withRunner(input, async ({ home, conductor, poll, faults }) => {
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    faults.loseDelivery = false;
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      goal: "調査",
      acceptance: ["確認"],
    });
    expect(start).toMatchObject({ runner_status: "queued", lease: { host_id: null } });
    const lease_id = start.lease.id;
    await poll();
    const state = await conductor("status", { lease_id });
    expect(state, state.reason).toMatchObject({ runner_status: "running" });
    expect(
      await conductor("send", { lease_id, text: "補足を反映" }, "runner-instruction"),
    ).toMatchObject({ ok: true });
    await poll();
    await poll();
    expect(await conductor("status", { lease_id })).toMatchObject({
      state: "finished",
      report: { summary: "補足を反映" },
    });
    expect(await readFile(join(home, "operations"), "utf8")).toBe(
      "submit\nstatus\nreply\nstatus\narchive\n",
    );
  });
}, 30000);

it("整理役は担当する Runner だけが指定された方法で一度受け取り、終了時に失効する", async () => {
  const invite = await call("connections/invite", { role: "runner", device: "mac-a" });
  const token = (await call("connections/redeem", {}, invite.body.invitation)).body.token;
  const task_id = (
    await call("tasks", { project_id: "quartetto", title: "整理役", data: { organizer: true } })
  ).body.id;
  const request = {
    project_id: "quartetto",
    task_id,
    agent_id: "codex",
    start: { goal: "整理", acceptance: ["確認"] },
  };
  expect((await call("leases", request)).status).toBe(400);
  expect((await call("starts/dispatch", request, "dot")).status).toBe(401);
  expect((await call("starts/dispatch", request, "relay")).status).toBe(403);
  const lease = (await call("starts/dispatch", request)).body;
  expect(lease.external_ref.organizer).toBe(true);
  const lease_id = lease.id;
  const body = { lease_id, delivery: "direct" };
  const issue = (params: unknown = body) => call("organizer/tokens", params, token);
  expect((await issue()).status).toBe(403);
  const route = `${runner}${lease.external_ref.runner_request_id}`;
  expect((await call(`${route}/claim`, {}, token)).body.start.lease_id).toBe(lease_id);
  expect((await issue({ ...body, delivery: "redeem" })).status).toBe(403);
  expect((await issue({ ...body, lease_id: "foreign" })).status).toBe(403);
  const issued = await issue();
  expect(issued.status).toBe(201);
  expect((await issue()).status).toBe(403);
  expect(
    (
      await call(
        `${route}/report`,
        { lease_id, version: 0, status: "failed", reason: "中止" },
        token,
      )
    ).status,
  ).toBe(200);
  const revoked = await env.DB.prepare("SELECT revoked_at FROM organizer_tokens WHERE id=?")
    .bind(issued.body.id)
    .first("revoked_at");
  expect(revoked).toBeTruthy();
  expect((await issue()).status).toBe(403);
});

it("指定ホストの Runner 以外に起動権を渡さず、未登録時に通常の lease を残さない", async () => {
  const task_id = (await call("tasks", { project_id: "quartetto", title: "担当ホスト" })).body.id;
  const params = {
    project_id: "quartetto",
    task_id,
    host_id: "other",
    agent_id: "codex",
    start: { goal: "確認", acceptance: ["テスト"] },
  };
  expect(
    (
      await call(
        "hosts/other",
        {
          name: "Other",
          start: "relay",
          max_concurrency: null,
          one_lease_per_project: true,
          access_policy: null,
          config: { ssh_host: "other", platform: "darwin", repo_root: "~/src" },
          enabled: true,
          sort_order: 2,
        },
        "hub",
        "PUT",
      )
    ).status,
  ).toBe(200);
  await env.DB.prepare("UPDATE hosts SET labels=? WHERE id='other'")
    .bind(JSON.stringify(["tool:codex", "key:codex", "os:macos"]))
    .run();
  const previous = env.START_RUNNER_HOST;
  try {
    expect((await call("starts/dispatch", params)).status).toBe(503);
    expect((await call(`leases?task_id=${task_id}`)).body.items).toEqual([]);
    const candidates = async () =>
      (await call("candidates?project_id=quartetto&runner=true")).body.candidates as {
        host_id: string | null;
        kind: string;
        operations: { adapter: string };
      }[];
    expect((await candidates()).some((c) => c.host_id === "other")).toBe(false);
    expect((await candidates()).find((c) => c.kind === "claude")?.operations.adapter).toBe(
      "claude-cli",
    );
    env.START_RUNNER_HOST = "mac-a, other";
    expect((await candidates()).some((c) => c.host_id === "other")).toBe(true);
    const invite = await call("connections/invite", { role: "runner", device: "other" });
    const token = (await call("connections/redeem", {}, invite.body.invitation)).body.token;
    expect((await call("connections/self", undefined, token)).body.runner_host).toBe("other");
    const lease = (await call("starts/dispatch", params)).body;
    const key = lease.external_ref.runner_request_id;
    expect((await call(`${runner}poll`, undefined, "relay")).body.queued).not.toContain(key);
    expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start).toBeNull();
    expect((await call(`runner/other/${key}/claim`, {}, "relay")).status).toBe(403);
    expect((await call(`runner/other/${key}/claim`, {}, token)).body.start.lease_id).toBe(lease.id);
    expect(
      (
        await call(
          `${runner}${key}/report`,
          { lease_id: lease.id, version: 0, status: "failed", reason: "違うホスト" },
          "relay",
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          `runner/other/${key}/report`,
          { lease_id: lease.id, version: 0, status: "failed", reason: "終了" },
          token,
        )
      ).status,
    ).toBe(200);
  } finally {
    env.START_RUNNER_HOST = previous;
    await env.DB.prepare("UPDATE hosts SET enabled=0 WHERE id='other'").run();
  }
});

it("ブランチの変更は元の依頼の冪等性を保ち、取り消し後の指示を受け付けない", async () => {
  const request = { ...input, request_id: "immutable", kind: "codex" };
  await call("starts", request, "dot");
  const { start } = (await call(`${runner}immutable/claim`, {}, "relay")).body;
  const lease_id = start.lease_id;
  expect(
    (
      await call("starts/immutable/control", {
        lease_id,
        action: "set_branch",
        brief_branch: "new-branch",
      })
    ).status,
  ).toBe(200);
  const retry = await call("starts", request, "dot");
  expect(retry.body).toMatchObject({
    input: request,
    branch_override: { brief_branch: "new-branch" },
    lease_id,
  });
  expect((await call("starts/immutable/control", { lease_id, action: "cancel" })).status).toBe(200);
  expect(
    (
      await call("starts/immutable/control", {
        lease_id,
        action: "set_branch",
        brief_branch: "later",
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(
        `${runner}immutable/report`,
        { lease_id, version: 2, status: "failed", reason: "cancelled" },
        "relay",
      )
    ).status,
  ).toBe(200);
});

it("プライマリを優先し、使用中は並列指定のときだけ別の担当へ渡す", async () => {
  const previous = await env.DB.prepare(
    "SELECT agent_id FROM primary_agent WHERE singleton=1",
  ).first<string>("agent_id");
  const reserve = async (parallel = false) => {
    const task_id = (await call("tasks", { project_id: "quartetto", title: "割り当て" })).body.id;
    return call("starts/dispatch", {
      project_id: "quartetto",
      task_id,
      parallel,
      start: { goal: "確認", acceptance: ["報告"] },
    });
  };
  const release = async (lease: { id: string; external_ref: { runner_request_id: string } }) => {
    expect(
      (
        await call(`starts/${lease.external_ref.runner_request_id}/control`, {
          action: "cancel",
          lease_id: lease.id,
        })
      ).status,
    ).toBe(200);
  };
  await env.DB.prepare(
    "INSERT OR REPLACE INTO primary_agent(singleton,agent_id) VALUES(1,'muse')",
  ).run();
  await env.DB.prepare("UPDATE agents SET max_concurrency=1 WHERE id='muse'").run();
  try {
    const first = await reserve();
    expect(first.body).toMatchObject({ agent_id: "muse", host_id: null });
    const blocked = await reserve();
    expect(blocked.body.error.code).toBe("primary_busy");
    const wait = await env.DB.prepare(
      "SELECT project_id FROM conductor_primary_waits WHERE task_id=?",
    )
      .bind(blocked.body.error.details.task_id)
      .first();
    expect(wait).toMatchObject({ project_id: "quartetto" });
    const second = await reserve(true);
    expect(second.body.agent_id).toBe("codex");
    await release(first.body);
    await release(second.body);
  } finally {
    await env.DB.prepare("UPDATE agents SET max_concurrency=NULL WHERE id='muse'").run();
    if (previous)
      await env.DB.prepare("UPDATE primary_agent SET agent_id=? WHERE singleton=1")
        .bind(previous)
        .run();
    else await env.DB.prepare("DELETE FROM primary_agent").run();
  }
});

it("利用上限で止まった CLI を閉じると、タスクを完了にせず Runner が片付ける", async () => {
  await withRunner(input, async ({ home, conductor, poll }) => {
    await writeFile(
      join(home, ".local/bin/qt-test-codex"),
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo exec; exit 0; fi
echo "usage limit" >&2
exit 1
`,
      { mode: 0o700 },
    );
    const { lease } = await conductor("start", {
      project_id: "quartetto",
      agent_id: "codex",
      goal: "利用上限",
      acceptance: ["確認"],
    });
    await poll();
    await poll();
    const lease_id = lease.id;
    expect(await conductor("status", { lease_id })).toMatchObject({
      state: "usage_limited",
      runner_status: "held",
    });
    expect(await conductor("close", { lease_id })).toMatchObject({ pending: true });
    await poll();
    expect(await conductor("status", { lease_id })).toMatchObject({
      state: "failed",
      reason: "stopped",
      lease_released: true,
    });
    expect((await call(`tasks/${lease.task_id}`)).body.status).not.toBe("done");
  });
}, 30000);

it("keeps single claims with an older Hub that does not advertise batching", async () => {
  await withRunner(input, async ({ conductor, poll, faults }) => {
    faults.legacyClaim = true;
    const start = await conductor(
      "start",
      {
        project_id: "quartetto",
        agent_id: "codex",
        goal: "確認",
        acceptance: ["確認"],
      },
      "legacy-claim-test",
    );
    await poll();
    expect(faults.claimCalls).toContain("single");
    expect(faults.claimCalls).not.toContain("batch");
    expect((await call(`starts/${start.request_id}`)).body.status).not.toBe("queued");
    await conductor("cancel", { lease_id: start.lease.id });
    await poll();
  });
}, 30000);

it("does not send a second claim in a poll whose batch grant response was lost", async () => {
  await withRunner(input, async ({ conductor, poll, faults }) => {
    const job = await conductor(
      "start",
      { project_id: "quartetto", agent_id: "codex", goal: "確認", acceptance: ["確認"] },
      "ambiguous-claim",
    );
    expect(job).toMatchObject({ runner_status: "queued" });
    faults.appendStaleClaim = true;
    faults.hideBatchResponse = true;
    await poll();
    expect(faults.claimCalls).toEqual(["batch"]);
    expect((await call(`starts/${job.request_id}`)).body.status).toBe("starting");
  });
}, 30000);
