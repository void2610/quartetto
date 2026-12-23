import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, vi } from "vitest";
import { type HeadlessCliSpec, createHeadlessCliAdapter } from "../src/adapters/cli-common.js";
import type { Caps } from "../src/caps.js";
import { shellQuote } from "../src/host-shell.js";
import { CLI_TEST_PATH, PROJECT_CONFIG } from "./fixtures.js";

export async function withRpc(
  spec: HeadlessCliSpec,
  driver: string,
  test: (f: ReturnType<typeof fixture>) => Promise<void>,
  mode = "ok",
) {
  const f = fixture(spec, driver, mode);
  try {
    await test(f);
  } finally {
    await f.clean();
  }
}

function fixture(spec: HeadlessCliSpec, driver: string, mode: string) {
  const home = mkdtempSync(join(tmpdir(), "qt-rpc-"));
  const id = "lse_124567890abcdef0";
  const dir = join(home, ".local/share/quartetto", spec.kind, id);
  const cli = join(home, "cli");
  const trace = () =>
    readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  writeFileSync(
    cli,
    String.raw`#!/usr/bin/env python3
import json, os, sys, signal
signal.alarm(30)
if "--help" in sys.argv:
    print("  ${spec.input?.rpc?.command}  stdio")
    sys.exit()
mode = os.environ["MODE"]
def emit(**event):
    print(json.dumps(event),flush=True)
def response(req,**result):
    emit(id=req["id"],result=result)
def receive():
    msg=json.loads(sys.stdin.readline())
    with open(os.path.join(os.environ["HOME"],"calls"),"a") as log:
        print(json.dumps(msg),file=log)
    return msg
${driver}
`,
    { mode: 0o700 },
  );
  const ctx: LeaseWithContext = {
    lease: {
      id,
      task_id: "tsk_124567890abcdef0",
      external_ref: {},
    },
    worker: {
      id: "test",
      kind: spec.kind,
      capabilities: [],
      config: {
        platform: "linux",
        ssh_host: "test",
        cli_path: cli,
        model: "test-model",
        repo_root: home,
      },
    },
    project: {
      id: "test",
      repo: "example/test",
      config: { ...PROJECT_CONFIG, local: { host: "test", path: home } },
    },
  };
  const caps = {
    processRun: async (argv: string[], opts?: { stdin?: string }) => {
      const run = spawnSync("/bin/sh", ["-c", argv[2] ?? ""], {
        env: { HOME: home, PATH: CLI_TEST_PATH, MODE: mode },
        encoding: "utf8",
        input: opts?.stdin,
        timeout: 20000,
      });
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    },
  } as unknown as Caps;
  const adapter = createHeadlessCliAdapter(caps, spec);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    ctx,
    delivery: adapter.delivery,
    trace,
    read,
    home,
    dir,
    async start() {
      const { external_ref } = await adapter.start(ctx, "最初の指示\n# 報告\n");
      Object.assign(ctx.lease.external_ref ?? {}, external_ref);
      expect(external_ref.live_input).toBe(true);
    },
    send: (text: string) => adapter.send(ctx, text),
    status: () => adapter.status(ctx),
    wait: () =>
      vi.waitFor(() => expect(existsSync(join(dir, "exit_code"))).toBe(true), { timeout: 8000 }),
    async clean() {
      if (existsSync(join(dir, "pid")) && !existsSync(join(dir, "exit_code")))
        await adapter.cancel(ctx);
      rmSync(home, { recursive: true, force: true });
    },
  };
}
