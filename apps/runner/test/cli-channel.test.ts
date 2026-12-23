import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
import { expect, it, vi } from "vitest";
import { claudeApiSpec, parseClaudeStreamEvents } from "../src/adapters/claude-api.js";
import { createHeadlessCliAdapter } from "../src/adapters/cli-common.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { shellQuote } from "../src/host-shell.js";
import { hubGet } from "../src/hub-client.js";
import { submitInstruction } from "../src/worker-instructions.js";
import { AGENT_CONFIG, CLI_TEST_PATH, PROJECT_CONFIG } from "./fixtures.js";

const cli = String.raw`#!/usr/bin/env python3
import sys, os, json, time
def emit(**obj):
    print(json.dumps(obj), flush=True)
home = os.environ["HOME"]
with open(home+"/starts", "a") as f:
    f.write(str(os.getpid())+"\n")
assert os.environ["ANTHROPIC_AUTH_TOKEN"] == "fake-test-key"
assert "ANTHROPIC_API_KEY" not in os.environ
assert "CLAUDE_CODE_OAUTH_TOKEN" not in os.environ
assert "CLAUDE_CODE_USE_BEDROCK" not in os.environ
assert "ANTHROPIC_CUSTOM_HEADERS" not in os.environ
assert "--input-format" in sys.argv and "--replay-user-messages" in sys.argv
assert "--resume" not in sys.argv
first = json.loads(sys.stdin.readline())
emit(type="system",subtype="init",session_id="session",apiKeySource="ANTHROPIC_AUTH_TOKEN")
emit(type="assistant",message={"content":[{"type":"text","text":"確認中"}]})
message = json.loads(sys.stdin.readline())
assert message["uuid"] != first["uuid"]
with open(home+"/got", "w") as f:
    f.write(message["message"]["content"])
mode=os.environ["TEST_MODE"]
if mode=="replay" or mode=="immediate":
    emit(type="user", isReplay=True, uuid=message["uuid"])
elif mode!="late-replay":
    emit(type="command_lifecycle",state="queued",command_uuid="wrong" if mode=="missing" else message["uuid"])
if mode=="missing":
    sys.exit(1)
if mode in ("follow", "late-replay"):
    emit(type="result",subtype="success",result="最初の結果",session_id="session")
    emit(type="command_lifecycle",state="completed",command_uuid=first["uuid"])
    if mode=="follow":
        emit(type="command_lifecycle",state="started",command_uuid=message["uuid"])
    else:
        emit(type="user",isReplay=True,uuid=message["uuid"])
    emit(type="system",subtype="init",session_id="session")
    emit(type="assistant",message={"content":[{"type":"text","text":"続けて確認中"}]})
    follow = json.loads(sys.stdin.readline())
    assert follow["uuid"] not in (first["uuid"], message["uuid"])
    with open(home+"/follow", "w") as f:
        f.write(follow["message"]["content"])
    emit(type="command_lifecycle",state="started",command_uuid=follow["uuid"])
if mode=="queue":
    emit(type="command_lifecycle",state="started",command_uuid=message["uuid"])
if mode=="last":
    emit(type="result",subtype="success",result="追加条件を確認しました",session_id="session")
    emit(type="command_lifecycle",state="completed",command_uuid=message["uuid"])
    assert sys.stdin.read()==""
    sys.exit(0)
while mode!="immediate" and not os.path.exists(home+"/end"):
    time.sleep(0.02)
emit(type="result",subtype="success",result="追加条件を確認しました",session_id="session")
assert sys.stdin.read()==""
`;

function fixture(mode: string) {
  const home = mkdtempSync(join(tmpdir(), "qt-live-"));
  const file = (name: string) => join(home, name);
  const path = (name: string) => file(`.local/share/quartetto/claude-api/lse_input/${name}`);
  const put = (name: string, value: string) => writeFileSync(file(name), value, { mode: 0o700 });
  const read = (name: string) => readFileSync(file(name), "utf8");
  mkdirSync(file(".config/quartetto/keys"), { recursive: true });
  put(".config/quartetto/keys/sample", "fake-test-key");
  put("cli", cli);
  const lease = {
    id: "lse_input",
    agent_id: "api",
    provider_id: "sample",
    host_id: "host",
    task_id: "tsk_input",
    project_id: "demo",
    status: "active",
    instruction_revision: 0,
    instruction_pending: 0,
    external_ref: {},
  };
  const ctx: LeaseWithContext = {
    lease,
    worker: { id: "api", kind: "claude-api", capabilities: [], config: {} },
    agent: { id: "api", kind: "claude-api", config: { cli_path: file("cli") } },
    host: {
      id: "host",
      access_policy: null,
      config: { ...AGENT_CONFIG["claude-api"], platform: "linux" },
    },
    provider: {
      id: "sample",
      name: "sample",
      model: "provider/model",
      base_url: "https://example.invalid",
      auth_env: "ANTHROPIC_AUTH_TOKEN",
      api_key_file: "sample",
    },
    project: {
      id: "demo",
      repo: "example/demo",
      config: { ...PROJECT_CONFIG, repo_paths: { host: home } },
    },
    task: { id: lease.task_id, title: "確認" },
  };
  const row = (body: unknown) => ({ ok: true, status: 200, text: JSON.stringify(body) });
  let item: Record<string, unknown> | undefined;
  const fetch: HubFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = JSON.parse(init.body ?? "{}");
    if (pathname.endsWith("/instructions")) {
      if (init.method === "GET") return row({ items: [item] });
      if (item?.request_id !== body.request_id) {
        item = { ...body, lease_id: lease.id, timing: "midway", state: "queued" };
        lease.instruction_revision++;
      }
      return row(item);
    }
    if (pathname.endsWith("/claim")) return row({ item: { ...item, delivery_id: "delivery" } });
    if (pathname.endsWith("/result")) {
      item = { ...item, state: body.state, detail: body.detail };
      return row(item);
    }
    if (pathname.endsWith("/events")) return row({});
    for (const [name, data] of Object.entries({
      leases: lease,
      projects: ctx.project,
      tasks: ctx.task,
      agents: ctx.agent,
      hosts: ctx.host,
      providers: ctx.provider,
    }))
      if (pathname.startsWith(`/v1/${name}/`)) return row(data);
    throw Error(pathname);
  };
  const caps = {
    fetch,
    processRun: async (argv: string[], opts?: { stdin?: string }) => {
      const run = spawnSync("/bin/sh", ["-c", argv[2] ?? ""], {
        env: {
          HOME: home,
          PATH: CLI_TEST_PATH,
          TEST_MODE: mode,
          ANTHROPIC_API_KEY: "unwanted",
          CLAUDE_CODE_OAUTH_TOKEN: "other",
          CLAUDE_CODE_USE_BEDROCK: "1",
          ANTHROPIC_CUSTOM_HEADERS: "unwanted",
        },
        encoding: "utf8",
        input: opts?.stdin,
        timeout: 20_000,
      });
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    },
  } as unknown as Caps;
  const adapter = createHeadlessCliAdapter(caps, claudeApiSpec);
  const hub = "https://hub.example";
  const status = async () => ({
    ...(await adapter.status(ctx)),
    ...(lease.instruction_revision
      ? {
          instructions: (
            (await hubGet(fetch, hub, `/v1/leases/${lease.id}/instructions`)) as {
              items: WorkerInstruction[];
            }
          ).items,
        }
      : {}),
  });
  const send = async ({
    text,
    request_id = "tool-test",
  }: { text: string; request_id?: string }) => {
    const instruction = await submitInstruction(caps, hub, ctx, adapter, text, request_id);
    return { ok: !["failed", "unknown"].includes(instruction.state), instruction };
  };
  const waitFile = async (name: string) =>
    vi.waitFor(() => expect(existsSync(path(name))).toBe(true), { timeout: 5000 });
  return {
    ctx,
    adapter,
    read,
    put,
    path,
    status,
    send,
    waitFile,
    async clean() {
      put("end", "");
      if (existsSync(path("pid")) && !existsSync(path("exit_code"))) await adapter.cancel(ctx);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

it.each(["queue", "replay", "missing", "immediate", "last"])(
  "追加指示は同じプロセスへ送り、入力 ID の受領を照合する (%s)",
  async (mode) => {
    const f = fixture(mode);
    try {
      const started = await f.adapter.start(f.ctx, "最初の依頼");
      Object.assign(f.ctx.lease.external_ref ?? {}, started.external_ref);
      await f.waitFile("input.sock");
      await vi.waitFor(
        async () =>
          expect(await f.status()).toMatchObject({
            state: "working",
            note: "確認中",
          }),
        { timeout: 5000 },
      );
      const text = "次は '追加' も確認してください\n$(echo hello) \\ \"終わり\"";
      const result = await f.send({ text });
      expect(result).toMatchObject({
        ok: mode !== "missing",
        instruction: { state: mode === "missing" ? "unknown" : "delivered", timing: "midway" },
      });
      expect(f.read("got")).toBe(text);
      expect(await f.send({ text })).toEqual(result);
      expect(f.read("starts").trim().split("\n")).toHaveLength(1);
      if (!["missing", "immediate", "last"].includes(mode)) {
        expect(existsSync(f.path("exit_code"))).toBe(false);
        expect(await f.status()).toMatchObject({
          state: "working",
          instructions: [{ state: "delivered" }],
        });
        f.put("end", "");
      }
      await f.waitFile("exit_code");
      expect(readFileSync(f.path("exit_code"), "utf8").trim()).toBe(mode === "missing" ? "1" : "0");
      expect(existsSync(f.path("input.sock"))).toBe(false);
      if (mode !== "missing")
        expect(
          parseClaudeStreamEvents(readFileSync(f.path("events.jsonl"), "utf8")).finalText,
        ).toBe("追加条件を確認しました");
    } finally {
      await f.clean();
    }
  },
  20000,
);

it.each(["follow", "late-replay"])(
  "応答の区切りをまたいだ指示の作業中にも同じ CLI に送れる (%s)",
  async (mode) => {
    const f = fixture(mode);
    try {
      const { external_ref } = await f.adapter.start(f.ctx, "最初の依頼");
      Object.assign(f.ctx.lease.external_ref ?? {}, external_ref);
      await f.waitFile("input.sock");
      const delivered = { ok: true, instruction: { state: "delivered", timing: "midway" } };
      expect(await f.send({ text: "追加" })).toMatchObject(delivered);
      await vi.waitFor(
        async () => {
          expect(await f.status()).toMatchObject({
            state: "working",
            note: "続けて確認中",
          });
        },
        { timeout: 5000 },
      );
      const next = { text: "さらに追加", request_id: "follow" };
      expect(await f.send(next)).toMatchObject(delivered);
      expect(f.read("got")).toBe("追加");
      expect(f.read("follow")).toBe(next.text);
      expect(f.read("starts").trim().split("\n")).toHaveLength(1);
      f.put("end", "");
      await f.waitFile("exit_code");
      expect(readFileSync(f.path("exit_code"), "utf8").trim()).toBe("0");
      expect(existsSync(f.path("input.sock"))).toBe(false);
    } finally {
      await f.clean();
    }
  },
  20000,
);

it("同じ実行場所でも別の担当には送らず、取り消したら待ち受けと子プロセスを閉じる", async () => {
  const f = fixture("queue");
  try {
    const { external_ref } = await f.adapter.start(f.ctx, "最初の依頼");
    Object.assign(f.ctx.lease.external_ref ?? {}, external_ref);
    await f.waitFile("input.sock");
    await vi.waitFor(() => expect(f.read("starts")).toMatch(/^\d+\n$/), { timeout: 5000 });
    const pid = Number(f.read("starts").trim());
    const other = { ...f.ctx, lease: { ...f.ctx.lease, id: "lse_other" } };
    await expect(f.adapter.send(other, "誤った宛先")).rejects.toThrow("一致しません");
    expect(() => f.read("got")).toThrow();
    await f.adapter.cancel(f.ctx);
    await vi.waitFor(
      () => {
        expect(existsSync(f.path("input.sock"))).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow();
      },
      { timeout: 5000 },
    );
  } finally {
    await f.clean();
  }
}, 15000);
