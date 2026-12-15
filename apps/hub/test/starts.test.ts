import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { taskQueries } from "../src/console-tasks.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "starts" },
});
let env: Env;
async function call(path: string, body?: unknown, token = "hub", method = body ? "POST" : "GET") {
  const res = await app.request(
    `/v1/${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: "hub",
    START_REQUEST_TOKEN: "dot",
    START_RUNNER_HOST: "mac-a",
    RELAY_AGENT_TOKENS: JSON.stringify({ "mac-a": "relay", other: "other" }),
  } as Env;
  const put = async (path: string, body: unknown) =>
    expect((await call(path, body, "hub", "PUT")).status).toBe(200);
  await put("projects/quartetto", projectBody("Quartetto", "example/quartetto"));
  await put("projects/game", projectBody("Game", null));
  await put("hosts/mac-a", {
    name: "Mac A",
    start: "relay",
    max_concurrency: null,
    one_lease_per_project: true,
    access_policy: null,
    config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
    enabled: true,
    sort_order: 10,
  });
  await db
    .prepare("UPDATE hosts SET labels=? WHERE id='mac-a'")
    .bind(
      JSON.stringify([
        "tool:codex",
        "os:macos",
        "reach:ssh",
        "key:codex",
        "tool:claude",
        "tool:agy",
        "key:provider-a",
        "key:provider-b",
      ]),
    )
    .run();
  await put("agents/codex", {
    kind: "codex",
    name: "Codex",
    pool_id: null,
    needs: ["tool:codex"],
    abilities: ["coding"],
    max_concurrency: null,
    config: { cli_path: "~/.local/bin/qt-test-codex", model: null },
    enabled: true,
    sort_order: 1,
  });
  for (const [kind, tool] of [
    ["antigravity", "agy"],
    ["claude-api", "claude"],
    ["claude", "claude"],
  ] as const) {
    await put(`agents/${kind}`, {
      kind,
      name: kind,
      pool_id: null,
      needs: [`tool:${tool}`],
      abilities: ["coding"],
      max_concurrency: null,
      config:
        kind === "claude"
          ? {}
          : {
              cli_path: `~/.local/bin/qt-test-${tool}`,
              ...(kind === "antigravity" ? { model: null } : {}),
            },
      enabled: true,
      sort_order: 2,
    });
  }
  await put("agents/muse", {
    kind: "muse",
    name: "Muse",
    pool_id: null,
    needs: ["reach:ssh"],
    abilities: ["coding"],
    max_concurrency: null,
    config: { control_host: "mac-a" },
    enabled: true,
    sort_order: 3,
  });
  for (const id of ["provider-a", "provider-b"]) {
    await put(`providers/${id}`, {
      name: id,
      pool_id: null,
      base_url: "https://example.org/api",
      auth_env: "ANTHROPIC_AUTH_TOKEN",
      api_key_file: id,
      model: "model/test",
      max_concurrency: 1,
      enabled: true,
      sort_order: 10,
    });
  }
});
afterAll(() => mf.dispose());

const input = {
  request_id: "example",
  project_id: "quartetto",
  goal: "確認",
  acceptance: ["結果を報告"],
};
const runner = "runner/mac-a/";
it("登録用の鍵と他ホストには起動権を渡さない", async () => {
  expect((await call("leases", undefined, "dot")).status).toBe(401);
  expect((await call(`${runner}poll`, undefined, "dot")).status).toBe(401);
  expect((await call(`${runner}poll`, undefined, "other")).status).toBe(403);
  expect((await call("runner/other/poll")).status).toBe(403);
  expect((await call("starts", { ...input, project_id: "game" }, "dot")).status).toBe(400);
  expect((await call("starts", { ...input, agent_id: "claude" }, "dot")).status).toBe(400);
  for (const kind of ["claude-cli", "claude-cloud", "claude-local", "../codex", "constructor"])
    expect((await call("starts", { ...input, kind }, "dot")).status).toBe(400);
  expect(
    (await call("starts", { ...input, kind: "codex", provider_id: "provider-a" }, "dot")).status,
  ).toBe(400);
});
it("再送と同時取得を一度に限り、不明な起動は保留し、確定した失敗だけを回収する", async () => {
  const ordinary = await call("tasks", { project_id: "quartetto", title: "通常の依頼" });
  expect(ordinary.status).toBe(201);
  const [a, b] = await Promise.all([call("starts", input, "dot"), call("starts", input, "dot")]);
  expect(a.status).toBe(200);
  expect(b.body.task_id).toBe(a.body.task_id);
  expect(await env.DB.prepare("SELECT count(*) n FROM tasks WHERE title='確認'").first("n")).toBe(
    1,
  );
  expect((await call("starts", { ...input, goal: "別件" }, "dot")).status).toBe(409);
  expect((await call(`${runner}poll`, undefined, "relay")).body.queued).toEqual(["example"]);
  const manual = { project_id: "quartetto", agent_id: "codex", host_id: "mac-a" };
  expect((await call("leases", { ...manual, task_id: a.body.task_id })).status).toBe(409);
  const busy = await call("leases", { ...manual, task_id: ordinary.body.id });
  expect(busy.status).toBe(201);
  const claim = () => call(`${runner}example/claim`, {}, "relay");
  expect((await claim()).body.start).toBeNull();
  const read = async () => (await call("starts/example", undefined, "dot")).body;
  expect((await read()).reason).toBe("project_busy");
  const detail = () => taskQueries(env.DB).task(a.body.task_id);
  expect((await detail()).start).toEqual({
    status: "queued",
    kind: "codex",
    reason: "project_busy",
  });
  await call(`leases/${busy.body.id}/release`, {});
  const claims = await Promise.all([claim(), claim()]);
  expect(claims.filter((r) => r.body.start)).toHaveLength(1);
  const { lease_id, version } = await read();
  expect(lease_id).toBeTruthy();
  expect((await detail()).start).toEqual({ status: "starting", kind: "codex", reason: null });
  const ticket = await call("connections/invite", { role: "runner", device: "mac-a" });
  const key = (await call("connections/redeem", {}, ticket.body.invitation)).body.token;
  expect((await call("leases?status=active", undefined, key)).body.items).toEqual([
    { id: lease_id, project_id: "quartetto" },
  ]);
  const route = `leases/${lease_id}/instructions`;
  const owner = { task_id: a.body.task_id, runner_request_id: "example" };
  const extra = {
    task_id: a.body.task_id,
    request_id: "acceptance",
    text: "テストを足してください",
  };
  expect((await call(route, extra, key)).status).toBe(403);
  expect((await call(route, extra)).body.state).toBe("queued");
  expect((await call(`${route}/claim`, { task_id: a.body.task_id, turn_ended: true })).status).toBe(
    409,
  );
  expect((await call(`${route}/claim`, { ...owner, turn_ended: true }, "other")).status).toBe(403);
  expect(
    (
      await call(
        `${runner}example/report`,
        {
          lease_id,
          version,
          status: "finished",
          result: { lease_id, task_id: a.body.task_id, status: "done" },
        },
        key,
      )
    ).status,
  ).toBe(409);
  const delivery = await call(`${route}/claim`, { ...owner, turn_ended: true }, key);
  expect(delivery.body.item.text).toBe(extra.text);
  expect(
    (
      await call(
        `${route}/result`,
        { ...owner, delivery_id: delivery.body.item.delivery_id, state: "delivered" },
        key,
      )
    ).status,
  ).toBe(200);
  const question = {
    kind: "question_to_human",
    content: "GitHub App の設定を確認してください",
    options: ["確認済み", "対象外"],
  };
  expect((await call("agenda", { ...question, ref: ordinary.body.id }, key)).status).toBe(403);
  expect((await call("agenda", { ...question, ref: a.body.task_id }, key)).status).toBe(201);
  const artifact = { kind: "url", ref: "https://example.org/check" };
  expect(
    (await call("artifacts", { ...artifact, task_id: ordinary.body.id }, "hub", "PUT")).status,
  ).toBe(200);
  const owned = { ...artifact, lease_id, task_id: a.body.task_id };
  expect((await call("artifacts", owned, key, "PUT")).status).toBe(403);
  expect(
    (await call("artifacts", { ...owned, ref: "https://example.org/new" }, key, "PUT")).status,
  ).toBe(200);
  expect((await call(`leases/${lease_id}/release`, {})).status).toBe(403);
  const report = (status: string, v = version) =>
    call(`${runner}example/report`, { lease_id, status, reason: "確認", version: v });
  expect(
    (
      await call(`${runner}example/report`, {
        lease_id,
        version,
        status: "finished",
        result: { lease_id, task_id: ordinary.body.id, status: "done" },
      })
    ).status,
  ).toBe(400);
  expect((await report("held")).status).toBe(200);
  expect((await detail()).start).toBeUndefined();
  expect((await detail()).leases[0]?.latest_worker_status).toBe("held");
  for (const [i, state] of ["usage_limited", "needs_input"].entries()) {
    const res = await call(`${runner}example/report`, {
      lease_id,
      version: version + i + 1,
      status: "held",
      reason: "診断専用の内容",
      result: { state },
    });
    expect(res.status).toBe(200);
    const task = await detail();
    expect(task.leases[0]?.latest_worker_status).toBe(state);
    expect(JSON.stringify(task.events)).not.toContain("診断専用の内容");
  }
  expect((await report("failed")).status).toBe(409);
  expect((await claim()).body.start).toBeNull();
  expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
  expect((await report("failed", version + 3)).status).toBe(200);
  expect((await detail()).task.status).toBe("waiting");
  expect((await detail()).start).toEqual({ status: "failed", kind: "codex", reason: null });
  expect((await detail()).events.find((e) => e.type === "lease.released")?.payload).toEqual({
    reason: "failed",
  });
  expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
  expect((await call("starts", input, "dot")).body.status).toBe("failed");
  expect((await claim()).body.start).toBeNull();
});

interface RunnerTest {
  home: string;
  submit: () => Promise<{ task_id: string }>;
  status: () => Promise<{
    lease_id: string;
    task_id: string;
    status: string;
    version: number;
    reason: string | null;
  }>;
  poll: (kill?: boolean) => Promise<string>;
  faults: { muse?: boolean; interruptAt: string; failContext: boolean; loseDelivery: boolean };
}

async function withRunner(
  request: typeof input & { kind?: string; provider_id?: string },
  run: (test: RunnerTest) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), "qt-runner-"));
  let interrupt: ChildProcess | undefined;
  const faults: RunnerTest["faults"] = {
    interruptAt: "running",
    failContext: false,
    loseDelivery: true,
  };
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (faults.failContext && req.url?.startsWith("/v1/leases/")) {
      faults.failContext = false;
      res.writeHead(503);
      res.end(JSON.stringify({ error: { code: "test_offline", message: "起動前の照会を中断" } }));
      return;
    }
    if (
      interrupt &&
      req.url?.endsWith("/report") &&
      JSON.parse(data).status === faults.interruptAt
    ) {
      interrupt.kill("SIGKILL");
      interrupt = undefined;
      res.destroy();
      return;
    }
    const response = await app.request(
      req.url ?? "/",
      {
        method: req.method,
        headers: {
          Authorization: req.headers.authorization ?? "",
          "Content-Type": "application/json",
        },
        body: data || undefined,
      },
      env,
    );
    if (faults.loseDelivery && req.url?.endsWith("/instructions/result") && response.ok) {
      faults.loseDelivery = false;
      res.destroy();
      return;
    }
    res.writeHead(response.status);
    res.end(await response.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("テスト用のポートがありません");
    await mkdir(join(home, "src/quartetto"), { recursive: true });
    await mkdir(join(home, ".local/bin"), { recursive: true });
    for (const role of ["runner", "request"]) {
      const invite = await call("connections/invite", { role, device: "mac-a" });
      expect(invite.status).toBe(201);
      const key = await call("connections/redeem", {}, invite.body.invitation);
      expect(key.status).toBe(200);
      await writeFile(join(home, role), key.body.token);
    }
    const exec = async (args: string[], kill = false) => {
      const child = spawn(process.execPath, ["--import", "tsx", ...args], {
        cwd: resolve("../.."),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          QT_HUB_URL: `http://127.0.0.1:${addr.port}`,
          QT_RELAY_HOST: "mac-a",
          QT_REPOSITORY: "sample-team/quartetto",
          ...(faults.muse ? { QT_MUSE_CONTROL_HOST: "mac-a" } : {}),
          QT_REQUEST_TOKEN_FILE: join(home, "request"),
          QT_RUNNER_TOKEN_FILE: join(home, "runner"),
          ...(request.kind === "claude"
            ? {
                ANTHROPIC_API_KEY: "other",
                ANTHROPIC_BASE_URL: "https://example.invalid",
                ANTHROPIC_AUTH_TOKEN: "other",
                CLAUDE_CODE_OAUTH_TOKEN: "other",
              }
            : {}),
        },
      });
      if (kill) interrupt = child;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (b) => {
        stdout += b;
      });
      child.stderr.on("data", (b) => {
        stderr += b;
      });
      child.stdin.end(args.includes("submit") ? JSON.stringify(request) : undefined);
      const [code, signal] = await once(child, "close");
      if (kill) {
        const failure =
          signal === "SIGKILL"
            ? null
            : (await call(`starts/${request.request_id}`, undefined, "dot")).body;
        expect(signal, failure?.reason ?? stderr).toBe("SIGKILL");
      } else expect(code, stderr).toBe(0);
      return stdout;
    };
    const command = "mods/conductor/runner/request.ts";
    const submit = async () => JSON.parse(await exec([command, "submit"]));
    const status = async () => JSON.parse(await exec([command, "status", request.request_id]));
    const poll = (kill = false) => exec(["mods/conductor/runner/main.ts", "--once"], kill);
    await run({ home, submit, status, poll, faults });
  } finally {
    server.close();
    await writeFile(join(home, "done"), "");
    await rm(home, { recursive: true, force: true });
  }
}
it("発行元と起動直後の Runner を終了しても、同じ Codex を引き継いで一度だけ結果を残す", async () => {
  await withRunner(
    { ...input, request_id: "cli" },
    async ({ home, submit, status, poll, faults }) => {
      await writeFile(
        join(home, ".local/bin/qt-test-codex"),
        `#!/bin/sh
if [ "$1" = "--help" ]; then echo exec; exit 0; fi
echo '{"type":"thread.started","thread_id":"same-session"}'
if [ "$2" = resume ]; then
  [ "$3" = same-session ] || exit 82
  echo resume >> "$HOME/turns"
  summary=$(cat)
else
  echo start >> "$HOME/starts"
  cat > "$HOME/brief"
  summary="最初の報告"
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"集計しています"}}'
  i=0
  while [ ! -e "$HOME/done" ] && [ "$i" -lt 300 ]; do i=$((i+1)); sleep 0.1; done
fi
lease=$(sed -n '1s/^QT-LEASE: //p' "$HOME/brief")
task=$(sed -n '2s/^QT-TASK: //p' "$HOME/brief")
while [ "$1" != "-o" ] && [ "$#" -gt 0 ]; do shift; done
printf 'qt-report\\n{"lease_id":"%s","task_id":"%s","status":"done","summary":"%s","questions":[],"artifacts":[]}\\n' "$lease" "$task" "$summary" > "$2"
`,
        { mode: 0o700 },
      );
      expect((await submit()).task_id).toBe((await submit()).task_id);
      await poll(true);
      const claimed = await status();
      expect(claimed.status).toBe("starting");
      const route = `leases/${claimed.lease_id}/instructions`;
      const message = { task_id: claimed.task_id, request_id: "cli-1", text: "追加の条件を反映" };
      expect((await call(route, message)).body).toMatchObject({
        state: "queued",
        timing: "midway",
      });
      const pidFile = join(home, ".local/share/quartetto/codex", claimed.lease_id, "pid");
      const pid = await readFile(pidFile, "utf8");
      await writeFile(pidFile, String(process.pid));
      await poll();
      expect((await status()).status).toBe("held");
      expect((await call(`leases/${claimed.lease_id}`)).body.status).toBe("active");
      await writeFile(pidFile, pid);
      await poll();
      expect(await status()).toMatchObject({
        status: "running",
        external_ref: { runner_request_id: "cli" },
      });
      const progress = await status();
      expect(progress).toMatchObject({
        activity_text: "集計しています",
        last_activity_at: expect.any(String),
      });
      expect((await call(route, message)).body).toMatchObject({
        state: "queued",
        timing: "after_turn",
      });
      await poll();
      expect((await status()).version).toBe(progress.version);
      expect((await call(route)).body.items).toMatchObject([{ state: "queued" }]);
      await writeFile(join(home, "done"), "");
      await poll();
      expect((await call(route)).body.items).toMatchObject([{ state: "delivered" }]);
      expect(faults.loseDelivery).toBe(false);
      expect((await status()).lease_id).toBe(claimed.lease_id);
      expect((await call(route, message)).body.state).toBe("delivered");
      faults.interruptAt = "finished";
      await poll(true);
      expect((await status()).status).toBe("running");
      await rm(join(home, ".local/share/quartetto/codex", claimed.lease_id), { recursive: true });
      await poll();
      expect(await status()).toMatchObject({
        status: "finished",
        result: { summary: message.text },
      });
      expect(await readFile(join(home, "turns"), "utf8")).toBe("resume\n");
      expect((await call(route, { ...message, request_id: "closed" })).status).toBe(409);
      expect(await readFile(join(home, "starts"), "utf8")).toBe("start\n");
      expect((await call(`leases/${claimed.lease_id}`)).body.status).toBe("released");
      await call("starts", { ...input, request_id: "before-start" }, "dot");
      faults.interruptAt = "failed";
      faults.failContext = true;
      await poll(true);
      expect((await call("starts/before-start", undefined, "dot")).body.status).toBe("starting");
      await poll();
      const before = (await call("starts/before-start", undefined, "dot")).body;
      expect(before).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("起動前の照会を中断"),
      });
      expect((await call(`leases/${before.lease_id}`)).body.status).toBe("released");
      expect(await readFile(join(home, "starts"), "utf8")).toBe("start\n");
      await rm(join(home, ".local/bin/qt-test-codex"));
      await call("starts", { ...input, request_id: "missing" }, "dot");
      await poll();
      await poll();
      const failed = (await call("starts/missing", undefined, "dot")).body;
      expect(failed).toMatchObject({
        status: "failed",
        result: { exit_code: 127, cleanup: expect.any(Array) },
      });
      expect((await call(`leases/${failed.lease_id}`)).body.status).toBe("released");
    },
  );
}, 30000);

it.each(["claude-api", "antigravity", "claude"])(
  "%s を扱える Runner にだけ割り当て、選んだ提供先だけを照会できる",
  async (kind) => {
    const request_id = `run-${kind}`;
    const provider_id = kind === "claude-api" ? "provider-b" : undefined;
    const result = await call("starts", { ...input, request_id, kind, provider_id }, "dot");
    expect(result.status).toBe(200);
    const ticket = await call("connections/invite", { role: "runner", device: "mac-a" });
    const token = (await call("connections/redeem", {}, ticket.body.invitation)).body.token;
    const path = `${runner}${request_id}`;
    const kinds = "?kinds=codex,antigravity,claude-api,claude";
    expect((await call(`${runner}poll`, undefined, token)).body.queued).not.toContain(request_id);
    expect((await call(`${path}/claim`, {}, token)).body.start).toBeNull();
    expect((await call(`${runner}poll${kinds}`, undefined, token)).body.queued).toContain(
      request_id,
    );
    const { start } = (await call(`${path}/claim${kinds}`, {}, token)).body;
    expect(start, (await call(`starts/${request_id}`)).body.reason).toMatchObject({
      kind,
      provider_id: provider_id ?? null,
      status: "starting",
    });
    expect((await call(`${runner}poll`, undefined, token)).body.owned).toHaveLength(0);
    expect((await call(`${runner}poll${kinds}`, undefined, token)).body.owned).toHaveLength(1);
    expect((await call("providers/provider-a", undefined, token)).status).toBe(403);
    expect((await call("providers/provider-b", undefined, token)).status).toBe(
      provider_id ? 200 : 403,
    );
    expect(
      (
        await call(
          `${path}/report`,
          {
            lease_id: start.lease_id,
            version: start.version,
            status: "failed",
            reason: "テスト終了",
          },
          token,
        )
      ).status,
    ).toBe(200);
    expect((await call("providers/provider-b", undefined, token)).status).toBe(403);
  },
);

it.each(["claude-api", "claude"])(
  "%s の起動直後に Runner が停止しても同じプロセスを照合し、途中で指示を一度だけ送る",
  async (kind) => {
    const api = kind === "claude-api";
    await withRunner(
      { ...input, request_id: `live-${kind}`, kind, provider_id: api ? "provider-b" : undefined },
      async ({ home, submit, status, poll, faults }) => {
        const repo = join(home, "src/quartetto");
        const git = (...args: string[]) =>
          execFileSync("git", args, {
            cwd: repo,
            env: { PATH: process.env.PATH, HOME: home },
            encoding: "utf8",
          }).trim();
        git("init", "-q", "-b", "main");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.org",
          "commit",
          "--allow-empty",
          "-qm",
          "init",
        );
        await mkdir(join(home, ".config/quartetto/keys"), { recursive: true });
        await writeFile(join(home, ".config/quartetto/keys/provider-b"), "test-only");
        const cliDir = join(home, api ? ".local/bin" : ".local/libexec/claude-code");
        await mkdir(cliDir, { recursive: true });
        await writeFile(
          join(cliDir, api ? "qt-test-claude" : "claude"),
          String.raw`#!/usr/bin/env python3
import json, os, sys, signal
signal.alarm(30)
if sys.argv[0].endswith("qt-test-claude"):
    assert os.environ.get("ANTHROPIC_AUTH_TOKEN") == "test-only"
    assert os.environ.get("ANTHROPIC_BASE_URL") == "https://example.org/api"
    assert os.environ.get("ANTHROPIC_MODEL") == "model/test"
else:
    assert not any(k in os.environ for k in ("ANTHROPIC_API_KEY","ANTHROPIC_BASE_URL","ANTHROPIC_AUTH_TOKEN","CLAUDE_CODE_OAUTH_TOKEN"))
    if sys.argv[1:]==["auth","status","--json"]:
        print(json.dumps(dict(loggedIn=True,authMethod="claude.ai",apiProvider="firstParty")))
        sys.exit(0)
    assert "acceptEdits" in sys.argv
    assert "--model" in sys.argv
def emit(**event):
    print(json.dumps(dict(event, session_id="one")), flush=True)
brief = json.loads(sys.stdin.readline())["message"]["content"].splitlines()
emit(type="system", subtype="init", apiKeySource="none")
emit(type="assistant",message={"content":[{"type":"text","text":"集計中"}]})
extra = json.loads(sys.stdin.readline())
emit(type="user",isReplay=True,uuid=extra["uuid"])
text = extra["message"]["content"]
with open(os.path.expanduser("~/received"),"a") as f:
    print(text,file=f)
report = {"lease_id":brief[0].split()[1],"task_id":brief[1].split()[1],"status":"done","summary":text,"questions":[],"artifacts":[]}
emit(type="result",subtype="success",result="qt-report\n"+json.dumps(report)+"\n")
`,
          { mode: 0o700 },
        );
        const { task_id } = await submit();
        await poll(true);
        const started = await status();
        expect(started.status, started.reason ?? "").toBe("starting");
        await poll();
        const recovered = await status();
        expect(recovered, recovered.reason ?? "").toMatchObject({
          status: "running",
          provider_id: api ? "provider-b" : null,
          external_ref: { live_input: true, branch_created: true },
        });
        const route = `leases/${started.lease_id}/instructions`;
        const msg = { task_id, request_id: `one-${kind}`, text: "受け取った条件" };
        expect((await call(route, msg)).body).toMatchObject({ timing: "midway", state: "queued" });
        await poll();
        expect((await call(route, msg)).body.state).toBe("delivered");
        expect(faults.loseDelivery).toBe(false);
        await poll();
        const done = await status();
        expect(done, done.reason ?? "").toMatchObject({
          status: "finished",
          result: { summary: msg.text },
        });
        expect(JSON.stringify(done)).not.toContain("test-only");
        expect(await readFile(join(home, "received"), "utf8")).toBe(`${msg.text}\n`);
        expect(git("branch", "--show-current")).toBe("main");
      },
    );
  },
  30000,
);

const fakeMuse = String.raw`#!/usr/bin/env python3
import json, sys, pathlib
home=pathlib.Path.home()
assert sys.argv[1:]==["runner"]
request=json.load(sys.stdin)
lease=request["lease_id"]
task=request["task_id"]
args=request["args"]
name=args[0]
url="https://muse.ai/thread/"+lease[4:]
with (home/"operations").open("a") as log:
    print(name,file=log)
if name=="submit":
    assert args[2].startswith("QT-LEASE: "+lease+"\nQT-TASK: "+task+"\n")
    print(json.dumps(dict(task_url=url,state="running")))
elif name=="lookup":
    print(json.dumps(dict(task_url=url)))
else:
    assert args[2]==url
    if name=="status":
        if (home/"permission").exists():
            print(json.dumps(dict(state="needs_approval",permission_request="確認が必要です")))
        elif (home/"offline").exists():
            print(json.dumps(dict(state="driver_error",error="一時停止")))
            sys.exit(3)
        elif (home/"stopped").exists():
            print(json.dumps(dict(state="running",busy=False,stop_visible=False,last_messages=["停止済み"])))
        elif (home/"received").exists():
            report=dict(lease_id=lease,task_id=task,status="done",summary=(home/"received").read_text(),artifacts=[],questions=[])
            print(json.dumps(dict(state="done",report=report)))
        else:
            print(json.dumps(dict(state="running",last_messages=["作業中"])))
    elif name=="reply":
        with (home/"received").open("x") as output:
            output.write(args[4])
        print('{"ok":true}')
    elif name=="archive":
        print('{"archived":true}')
    elif name=="cancel":
        print('{"ok":true}')
    else:
        raise ValueError(name)
`;

it("起動報告の前に Runner が止まっても Muse の会話を復旧し、許可を自動で押さずに追加指示と成果を渡す", async () => {
  await withRunner(
    { ...input, request_id: "muse-live", kind: "muse" },
    async ({ home, submit, status, poll, faults }) => {
      await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
      const { task_id } = await submit();
      await poll();
      expect((await status()).status).toBe("queued");
      faults.muse = true;
      await poll(true);
      const started = await status();
      expect(started.status, started.reason ?? "").toBe("starting");
      await poll();
      const recovered = await status();
      const url = `https://muse.ai/thread/${started.lease_id.slice(4)}`;
      expect(recovered, recovered.reason ?? "").toMatchObject({
        status: "running",
        external_ref: { task_url: url, muse_control_host: "mac-a" },
      });
      const report = `${runner}muse-live/report`;
      for (const ref of [
        { task_url: "https://muse.ai/", muse_control_host: "mac-a" },
        { task_url: "https://muse.ai/thread/other", muse_control_host: "mac-a" },
        { task_url: url, muse_control_host: "other" },
      ]) {
        expect(
          (
            await call(report, {
              lease_id: started.lease_id,
              version: recovered.version,
              status: "running",
              external_ref: ref,
            })
          ).status,
        ).toBe(400);
      }
      await writeFile(join(home, "offline"), "");
      await poll();
      expect((await status()).status).toBe("held");
      await rm(join(home, "offline"));
      await writeFile(join(home, "permission"), "");
      const route = `leases/${started.lease_id}/instructions`;
      const msg = { task_id, request_id: "muse-condition", text: "受け取った条件" };
      expect((await call(route, msg)).body).toMatchObject({ state: "queued", timing: "midway" });
      await poll();
      expect(await status()).toMatchObject({ status: "held", result: { approval_waiting: true } });
      expect((await call(route, msg)).body.state).toBe("queued");
      await rm(join(home, "permission"));
      await poll();
      expect((await call(route, msg)).body.state).toBe("delivered");
      await poll();
      const done = await status();
      expect(done, done.reason ?? "").toMatchObject({
        status: "finished",
        result: { summary: msg.text },
      });
      expect(await readFile(join(home, "operations"), "utf8")).toBe(
        "submit\nlookup\nstatus\nstatus\nstatus\nstatus\nreply\nstatus\narchive\n",
      );
    },
  );
}, 30000);

it("取り消した Muse の停止が確認できるまで lease を保持する", async () => {
  await withRunner(
    { ...input, request_id: "cancel-muse", kind: "muse" },
    async ({ home, submit, status, poll, faults }) => {
      await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
      faults.muse = true;
      const { task_id } = await submit();
      await poll();
      const { lease_id } = await status();
      expect(
        (await call(`tasks/${task_id}`, { status: "cancelled" }, "hub", "PATCH")).body,
      ).toMatchObject({ status: "cancelled" });
      await poll();
      await poll();
      expect((await status()).status).toBe("held");
      expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
      await writeFile(join(home, "stopped"), "");
      await poll();
      expect(await status()).toMatchObject({ status: "failed", reason: "task_cancelled" });
      expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
      expect(await readFile(join(home, "operations"), "utf8")).toBe(
        "submit\nstatus\ncancel\nstatus\nstatus\narchive\n",
      );
    },
  );
}, 30000);
