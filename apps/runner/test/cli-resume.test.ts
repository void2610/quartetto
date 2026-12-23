import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import { expect, it, vi } from "vitest";
import { antigravitySpec } from "../src/adapters/antigravity.js";
import { claudeApiSpec } from "../src/adapters/claude-api.js";
import { claudeCliSpec } from "../src/adapters/claude-cli.js";
import { createHeadlessCliAdapter } from "../src/adapters/cli-common.js";
import { codexSpec } from "../src/adapters/codex.js";
import type { Caps } from "../src/caps.js";
import { AGENT_CONFIG, CLI_TEST_PATH, PROJECT_CONFIG } from "./fixtures.js";

const scenarios = [
  {
    spec: codexSpec,
    init: { type: "thread.started", thread_id: "thread-01" },
    option: "resume",
    event: { type: "item.completed", item: { type: "agent_message", text: "作業中" } },
  },
  {
    spec: antigravitySpec,
    init: { event: "init", conversation_id: "thread-01" },
    option: "--conversation",
    event: { event: "step_update", step_update: { step_type: "tool", tool_name: "作業中" } },
  },
  ...[claudeApiSpec, claudeCliSpec].map((spec) => ({
    spec,
    init: { type: "system", subtype: "init", session_id: "thread-01" },
    option: "--resume",
    event: { type: "assistant", message: { content: [{ type: "text", text: "作業中" }] } },
  })),
];

it.each(scenarios)("$spec.kind の途中送信の宣言と入力方式が一致する", ({ spec }) => {
  expect(Boolean(spec.input)).toBe(WORKER_PROFILES[spec.kind].send === "midway");
});

it.each(scenarios)(
  "$spec.kind はログ先頭の会話を再開し前のターンの報告を破棄する",
  async ({ spec, init, option, event }) => {
    const home = mkdtempSync(join(tmpdir(), "qt-resume-"));
    const workdir = join(home, "再開 '作業' $1");
    mkdirSync(workdir);
    const path = (name: string) => join(home, name);
    const write = (name: string, text: string) => writeFileSync(path(name), text, { mode: 0o700 });
    const read = (name: string) => readFileSync(path(name), "utf8");
    const prompt = "追加の条件を確認";
    const caps = {
      processRun: async (argv: readonly string[]) => {
        const result = spawnSync("/bin/sh", ["-c", argv[2] ?? ""], {
          env: { HOME: home, PATH: CLI_TEST_PATH },
          encoding: "utf8",
        });
        return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
      },
    } as unknown as Caps;
    const ctx: LeaseWithContext = {
      lease: {
        id: "lse_0000000000000001",
        task_id: "tsk_0000000000000001",
        external_ref: { run_dir: home },
      },
      worker: {
        id: "worker",
        kind: spec.kind,
        capabilities: [],
        config: {
          ...AGENT_CONFIG[spec.kind],
          cli_path: path("cli"),
          api_key_file: path("key"),
          platform: "linux",
        },
      },
      project: {
        id: "test",
        repo: "example/test",
        config: {
          ...PROJECT_CONFIG,
          local: { host: "mac-a", path: workdir },
        },
      },
    };
    const adapter = createHeadlessCliAdapter(caps, { ...spec, binary: path("cli") });
    try {
      write("key", "placeholder");
      write(
        "events.jsonl",
        `${JSON.stringify(init)}\n${"x".repeat(300000)}\n${JSON.stringify(event)}\n`,
      );
      write("last.txt", "前のターンの報告");
      write("pid", String(process.pid));
      expect(await adapter.status(ctx)).toMatchObject({
        state: "working",
        note: "作業中",
        last_activity_at: expect.any(String),
      });
      await expect(adapter.send(ctx, prompt)).rejects.toThrow("実行中");
      write("pid", "");
      await expect(adapter.send(ctx, prompt)).rejects.toThrow("終了記録");
      write("exit_code", "0");
      write(
        "cli",
        `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit 0; fi
printf '%s\\n' "$@" > "$HOME/args"
if [ "$1" = "-p" ] && [ "$2" = "--output-format" ]; then IFS= read -r message; printf %s "$message" > "$HOME/message"; elif [ "$1" = "-p" ]; then printf %s "$2" > "$HOME/message"; else cat > "$HOME/message"; fi
exit 12
`,
      );
      await adapter.send(ctx, prompt);
      await vi.waitFor(() => expect(existsSync(path("exit_code"))).toBe(true), { timeout: 5000 });
      expect(read("exit_code").trim()).toBe("12");
      expect(read("args")).toContain(`${option}\nthread-01`);
      expect(
        spec.input && !spec.input.rpc
          ? JSON.parse(read("message")).message.content
          : read("message"),
      ).toBe(prompt);
      expect(read("session_id")).toBe("thread-01");
      expect(existsSync(path("last.txt"))).toBe(false);
      expect((await adapter.status(ctx)).state).toBe("failed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  15000,
);
