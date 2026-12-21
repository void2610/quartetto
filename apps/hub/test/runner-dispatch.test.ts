import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { startOnMcp } from "./mcp-fixture.js";
import { call, env, fakeMuse, input, runner, withRunner } from "./runner-fixture.js";

it("Muse のエージェントの SSH 設定を Runner の作業ホストと取り違えない", async () => {
  await env.DB.prepare(
    "UPDATE agents SET config=json_set(config,'$.ssh_host','muse-control') WHERE id='muse'",
  ).run();
  try {
    await withRunner(input, async ({ home, launch, poll, faults }) => {
      await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
      faults.muse = true;
      const start = await launch({
        project_id: "quartetto",
        kind: "muse",
        host_id: "mac-a",
        goal: "操作と作業の割り当てを確認",
        acceptance: ["確認"],
      });

      expect((await call(`leases/${start.lease_id}`)).body.host_id).toBe("mac-a");
      expect((await start.read()).status).toBe("running");

      expect(await readFile(join(home, "operations"), "utf8")).toBe("submit\n");
      await start.control("cancel");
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

it("Muse が未設定の間は待機し、起動後に設定を失った場合は復旧まで担当を保持する", async () => {
  await withRunner(input, async ({ home, poll, faults }) => {
    const start = await startOnMcp(env, { ...input, kind: "muse", request_id: "restore" });
    expect((await call(`${runner}poll?kinds=codex`)).body.queued).not.toContain(start.key);
    await poll();
    expect((await call(`starts/${start.key}`)).body).toMatchObject({
      status: "queued",
      lease_id: null,
    });

    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;

    const status = async () => (await call(`starts/${start.key}`)).body;

    await poll();
    expect((await status()).status).toBe("running");
    faults.muse = false;
    await poll();
    const held = await status();
    expect(held).toMatchObject({ status: "held", reason: expect.stringContaining("muse") });
    expect((await call(`leases/${held.lease_id}`)).body.status).toBe("active");
    await poll();
    expect((await status()).version).toBe(held.version);
    faults.muse = true;
    await poll();
    expect((await status()).status).toBe("running");
    expect(await readFile(join(home, "operations"), "utf8")).toBe("submit\nstatus\n");
    await start.control("cancel");
    await poll();
    await writeFile(join(home, "stopped"), "");
    await poll();
    expect((await call(`leases/${held.lease_id}`)).body.status).toBe("released");
  });
}, 30000);

it("一時停止の確認より先に届いた指示は同じ Muse が止まってから渡す", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    faults.loseDelivery = false;

    const start = await launch({ ...input, kind: "muse", request_id: "interrupt-example" });
    const { lease_id } = start;
    const key = `starts/${start.key}`;
    expect(await start.control("interrupt")).toMatchObject({ control_pending: "interrupt" });
    await poll();
    expect(await start.send("続けてください", "resume-example")).toMatchObject({ state: "queued" });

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

    expect(await start.read()).toMatchObject({
      status: "finished",
      result: { summary: "続けてください" },
    });

    expect(await readFile(join(home, "operations"), "utf8")).toBe(
      "submit\nstatus\ncancel\nstatus\nstatus\nstatus\nreply\nstatus\narchive\n",
    );
  });
}, 30000);

it("MCP から Runner に起動と再割り当てを頼み、会話だけを引き継ぐ", async () => {
  await withRunner(input, async ({ home, launch, poll }) => {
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

    const first = await launch({ ...input, request_id: "runner-one", goal: "初回" });
    await poll();
    expect(await first.read()).toMatchObject({
      status: "finished",
      result: { report_status: "done" },
    });
    const second = await startOnMcp(
      env,
      { ...input, request_id: "runner-two", goal: "続き" },
      { reuse: first },
    );
    expect(second.task_id).not.toBe(first.task_id);
    await poll();
    await poll();
    expect(await second.read(), (await call(`starts/${second.key}`)).body.reason).toMatchObject({
      status: "finished",
      result: { report_status: "done" },
    });

    expect(await readFile(join(home, "turns"), "utf8")).toBe("start\nresume\n");
    for (const [item, goal] of [
      [first, "初回"],
      [second, "続き"],
    ] as const) {
      const brief = await readFile(
        join(
          home,
          ".local/share/quartetto/codex",
          String((await item.read()).lease_id),
          "brief.txt",
        ),
        "utf8",
      );
      expect(brief).toContain(`QT-TASK: ${item.task_id}`);

      expect(brief).toContain(goal);
    }
  });
}, 30000);

it("ホストを使わない Muse も Runner が所有し、MCP からの指示を同じ会話に渡す", async () => {
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    faults.loseDelivery = false;

    const start = await launch({ ...input, kind: "muse", request_id: "hostless" });
    expect((await call(`leases/${start.lease_id}`)).body.host_id).toBeNull();
    expect((await start.read()).status).toBe("running");
    expect(await start.send("補足を反映", "runner-instruction")).toMatchObject({ state: "queued" });
    await poll();
    await poll();
    expect(await start.read()).toMatchObject({
      status: "finished",
      result: { summary: "補足を反映" },
    });

    expect(await readFile(join(home, "operations"), "utf8")).toBe(
      "submit\nstatus\nreply\nstatus\narchive\n",
    );
  });
}, 30000);

it("MCP が指定した登録ホストの Runner にだけ起動権を渡す", async () => {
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

    const { key } = await startOnMcp(env, {
      ...input,
      host_id: "other",
      request_id: "pinned-host",
    });

    expect((await call(`${runner}poll`, undefined, "relay")).body.queued).not.toContain(key);
    expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start).toBeNull();
    expect((await call(`runner/other/${key}/claim`, {}, "relay")).status).toBe(403);

    const start = (await call(`runner/other/${key}/claim`, {}, token)).body.start;
    expect(start.host_id).toBe("other");

    expect(
      (
        await call(
          `${runner}${key}/report`,
          {
            lease_id: start.lease_id,
            version: start.version,
            status: "failed",
            reason: "違うホスト",
          },
          "relay",
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          `runner/other/${key}/report`,
          { lease_id: start.lease_id, version: start.version, status: "failed", reason: "終了" },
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

  const job = await startOnMcp(env, request);
  const { start } = (await call(`${runner}${job.key}/claim`, {}, "relay")).body;
  const { lease_id } = start;
  await job.control("set_branch", "new-branch");
  expect((await startOnMcp(env, request)).task_id).toBe(job.task_id);
  const path = `starts/${job.key}`;
  expect((await call(path)).body).toMatchObject({
    input: { ...request, request_id: job.key },
    branch_override: { brief_branch: "new-branch" },
    lease_id,
  });
  const cancelled = await job.control("cancel");
  expect(cancelled.control_pending).toBe("cancel");
  expect(
    (await call(`${path}/control`, { lease_id, action: "set_branch", brief_branch: "later" }))
      .status,
  ).toBe(409);
  expect(
    (
      await call(
        `${runner}${job.key}/report`,
        { lease_id, version: cancelled.version, status: "failed", reason: "cancelled" },
        "relay",
      )
    ).status,
  ).toBe(200);
});

it("利用上限で止まった CLI を閉じると、タスクを完了にせず Runner が片付ける", async () => {
  await withRunner(input, async ({ home, launch, poll }) => {
    await writeFile(
      join(home, ".local/bin/qt-test-codex"),
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo exec; exit 0; fi
echo "usage limit" >&2
exit 1
`,
      { mode: 0o700 },
    );

    const job = await launch({ ...input, request_id: "usage", goal: "利用上限" });
    await poll();
    expect(await job.read()).toMatchObject({ status: "held", result: { state: "usage_limited" } });
    expect(await job.control("close")).toMatchObject({ control_pending: "close" });
    await poll();
    expect(await job.read()).toMatchObject({ status: "failed" });
    expect((await call(`leases/${job.lease_id}`)).body.status).toBe("released");
    expect((await call(`tasks/${job.task_id}`)).body.status).not.toBe("done");
  });
}, 30000);

it("keeps single claims with an older Hub that does not advertise batching", async () => {
  await withRunner(input, async ({ poll, faults }) => {
    faults.legacyClaim = true;

    const start = await startOnMcp(env, { ...input, request_id: "legacy-claim-test" });
    await poll();

    expect(faults.claimCalls).toContain("single");
    expect(faults.claimCalls).not.toContain("batch");

    expect((await start.read()).status).not.toBe("queued");
    await start.control("cancel");

    await poll();
  });
}, 30000);

it("does not send a second claim in a poll whose batch grant response was lost", async () => {
  await withRunner(input, async ({ poll, faults }) => {
    const job = await startOnMcp(env, { ...input, request_id: "ambiguous-claim" });
    expect((await call(`starts/${job.key}`)).body.status).toBe("queued");

    faults.appendStaleClaim = true;
    faults.hideBatchResponse = true;
    await poll();
    expect(faults.claimCalls).toEqual(["batch"]);
    expect((await call(`starts/${job.key}`)).body.status).toBe("starting");
  });
}, 30000);
