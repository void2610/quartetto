import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "starts" },
});
export let env: Env;
export async function call(
  path: string,
  body?: unknown,
  token = "hub",
  method = body ? "POST" : "GET",
) {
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
    config: { control_host: "mac-a", mac_access: null },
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

export const input = {
  request_id: "example",
  project_id: "quartetto",
  goal: "確認",
  acceptance: ["結果を報告"],
};
export const runner = "runner/mac-a/";
interface RunnerTest {
  home: string;
  monitor: () => Promise<string>;
  bridge: (source: string) => Promise<string>;
  guard: (
    operation: unknown,
  ) => Promise<{ code: number | null; action: string; rule?: string; reason?: string }>;
  conductor: (
    name: string,
    args: Record<string, unknown>,
    toolId?: string,
  ) => Promise<{
    lease: { id: string; task_id: string; status: string; external_ref: Record<string, unknown> };
    request_id: string;
    pending?: boolean;
    state?: string;
    reason?: string;
    runner_status?: string;
    error?: unknown;
  }>;
  submit: () => Promise<{ task_id: string }>;
  status: () => Promise<{
    lease_id: string;
    task_id: string;
    status: string;
    version: number;
    reason: string | null;
  }>;
  poll: (kill?: boolean) => Promise<string>;
  faults: {
    muse?: boolean;
    githubFixture?: boolean;
    interruptAt: string;
    failContext: boolean;
    loseDelivery: boolean;
    claimInput?: Record<string, unknown>;
    /** Hub が取得を受理した直後に Runner を止め、応答を届けない */
    killAfterClaim?: boolean;
    legacyClaim?: boolean;
    hideBatchResponse?: boolean;
    appendStaleClaim?: boolean;
    claimCalls: string[];
  };
}

export async function withRunner(
  request: typeof input & { kind?: string; provider_id?: string; claude_reason?: string },
  run: (test: RunnerTest) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), "qt-runner-"));
  let interrupt: ChildProcess | undefined;
  const faults: RunnerTest["faults"] = {
    interruptAt: "running",
    failContext: false,
    loseDelivery: true,
    claimCalls: [],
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
          ...(req.headers["idempotency-key"]
            ? { "Idempotency-Key": String(req.headers["idempotency-key"]) }
            : {}),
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
    if (faults.killAfterClaim && interrupt && req.url?.includes("/claim") && response.ok) {
      faults.killAfterClaim = false;
      interrupt.kill("SIGKILL");
      interrupt = undefined;
      res.destroy();
      return;
    }
    res.writeHead(response.status);
    if (req.url?.startsWith("/v1/runner/") && req.url.includes("/claim")) {
      faults.claimCalls.push(req.url.includes("/claim-batch") ? "batch" : "single");
      if (faults.hideBatchResponse && req.url.includes("/claim-batch") && response.ok) {
        faults.hideBatchResponse = false;
        res.end("claim response intentionally unreadable");
        return;
      }
    }
    if (
      (faults.legacyClaim || faults.appendStaleClaim) &&
      req.url?.includes("/poll?") &&
      response.ok
    ) {
      const result = (await response.json()) as Record<string, unknown>;
      if (faults.legacyClaim) result.claim_batch = undefined;
      if (faults.appendStaleClaim && Array.isArray(result.queued)) result.queued.push("stale");
      res.end(JSON.stringify(result));
      return;
    }
    if (faults.claimInput && req.url?.includes("/claim") && response.ok) {
      const claim = (await response.json()) as { start?: { input: Record<string, unknown> } };
      if (claim.start) Object.assign(claim.start.input, faults.claimInput);
      res.end(JSON.stringify(claim));
      return;
    }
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
    const exec = async (args: string[], kill = false, isolated = false) => {
      const child = spawn(process.execPath, ["--import", "tsx", ...args], {
        cwd: resolve("../.."),
        env: {
          PATH: isolated
            ? join(home, "isolated")
            : faults.githubFixture
              ? `${join(home, ".local/bin")}:${process.env.PATH}`
              : process.env.PATH,
          HOME: home,
          QT_HUB_URL: `http://127.0.0.1:${addr.port}`,
          QT_RELAY_HOST: "mac-a",
          QT_REPOSITORY: "sample-team/quartetto",
          ...(faults.muse ? { QT_MUSE_CONTROL_HOST: "mac-a" } : {}),
          ...(isolated
            ? { QT_HUB_TOKEN_FILE: join(home, "hub") }
            : {
                QT_REQUEST_TOKEN_FILE: join(home, "request"),
                QT_RUNNER_TOKEN_FILE: join(home, "runner"),
              }),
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
          signal === "SIGKILL" ? null : (await call(`starts/${request.request_id}`)).body;
        expect(signal, failure?.reason ?? stderr).toBe("SIGKILL");
      } else expect(code, stderr).toBe(0);
      return stdout;
    };
    const command = "mods/conductor/runner/request.ts";
    const submit = async () => JSON.parse(await exec([command, "submit"]));
    const status = async () => JSON.parse(await exec([command, "status", request.request_id]));
    const poll = (kill = false) => exec(["mods/conductor/runner/main.ts", "--once"], kill);
    // Conductor にプロセス操作を渡さず、Hub への依頼だけで完結することを確かめる。
    const conductor: RunnerTest["conductor"] = async (name, params, toolId) =>
      JSON.parse(
        await exec([
          "--input-type=module",
          "-e",
          `
        import {runExecTool} from "./mods/conductor/src/exec-tools.ts";
        const caps = {fetch:async (url,init) => {
          const res = await fetch(url,{...init,headers:{...init.headers,Authorization:"Bearer hub"}});
          return {status:res.status,ok:res.ok,text:await res.text()};
        }};
        const result=await runExecTool(caps,process.env.QT_HUB_URL,...${JSON.stringify([`qt_exec_${name}`, params, toolId])});
        console.log(JSON.stringify(result));`,
        ]),
      );
    const bridge = async (source: string) =>
      exec(["--input-type=module", "-e", source], false, true);
    const monitor = async () => {
      const invite = await call("connections/invite", { role: "hub", device: "mac-a" });
      const key = await call("connections/redeem", {}, invite.body.invitation);
      expect(key.status).toBe(200);
      await writeFile(join(home, "hub"), key.body.token, { mode: 0o600 });
      return exec(["mods/conductor/monitor/main.ts", "--once"], false, true);
    };
    const guard = async (operation: unknown) => {
      await writeFile(join(home, "guard-hub"), "hub", { mode: 0o600 });
      const child = spawn(resolve("../../quartetto"), ["guard"], {
        cwd: join(home, "src/quartetto"),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          QT_REPOSITORY: "sample-team/quartetto",
          QT_RELAY_HOST: "mac-a",
          QT_HUB_URL: `http://127.0.0.1:${addr.port}`,
          QT_HUB_TOKEN_FILE: join(home, "guard-hub"),
        },
      });
      let output = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        err += chunk;
      });
      child.stdin.end(JSON.stringify(operation));
      const [code] = await once(child, "close");
      if (!output) throw new Error(err);
      return { code, ...JSON.parse(output) };
    };
    await run({ home, submit, status, poll, faults, conductor, monitor, bridge, guard });
  } finally {
    server.close();
    await writeFile(join(home, "done"), "");
    await rm(home, { recursive: true, force: true });
  }
}
export const fakeMuse = String.raw`#!/usr/bin/env python3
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
            print(json.dumps(dict(state="running",busy=False,stop_visible=False,thread_open_items=0,last_messages=["停止済み"])))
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
