import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { afterEach, expect, it } from "vitest";
import {
  archiveCodexThread,
  codexSessionFrom,
  unarchiveCodexThread,
} from "../src/adapters/codex-thread.js";
import type { Caps } from "../src/caps.js";
import { AGENT_CONFIG, CLI_TEST_PATH, PROJECT_CONFIG } from "./fixtures.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

// App Server の代わりに、受けた操作と会話 ID を記録して成功か失敗を返す
const fakeCodex = (fail = false) => `#!/bin/sh
[ "$1" = app-server ] || exit 2
IFS= read -r init
echo '{"jsonrpc":"2.0","id":1,"result":{}}'
IFS= read -r initialized
IFS= read -r call
printf '%s\\n' "$call" >> "$HOME/calls"
${fail ? `echo '{"jsonrpc":"2.0","id":2,"error":{"message":"no rollout found"}}'` : `echo '{"jsonrpc":"2.0","id":2,"result":{}}'`}
`;

function setup(fail = false, waitingOn: string | null = null) {
  const home = mkdtempSync(join(tmpdir(), "qt-codex-thread-"));
  homes.push(home);
  writeFileSync(join(home, "codex"), fakeCodex(fail), { mode: 0o700 });
  const caps = {
    processRun: async (argv: readonly string[]) => {
      const result = spawnSync("/bin/sh", ["-c", argv[2] ?? ""], {
        env: { HOME: home, PATH: CLI_TEST_PATH },
        encoding: "utf8",
      });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  } as unknown as Caps;
  const lease = {
    lease: {
      id: "lse_0000000000000001",
      task_id: "tsk_0000000000000001",
      external_ref: { run_dir: home },
    },
    worker: {
      id: "codex",
      kind: "codex",
      capabilities: [],
      config: { ...AGENT_CONFIG.codex, cli_path: join(home, "codex"), platform: "linux" },
    },
    project: { id: "test", repo: "example/test", config: PROJECT_CONFIG },
    task: { data: waitingOn ? { waiting_on: waitingOn } : {} },
  } as unknown as LeaseWithContext;
  const calls = () =>
    readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: { threadId: string } });
  return { home, caps, lease, calls };
}

it("会話 ID は控えた session_id を優先し、無ければログ先頭の記録から読む", () => {
  const head = `${JSON.stringify({ type: "thread.started", thread_id: "019a-thread-01" })}\n`;
  expect(codexSessionFrom("saved-thread-02\n", head)).toBe("saved-thread-02");
  expect(codexSessionFrom("", head)).toBe("019a-thread-01");
  // App Server で動かしたときの記録 (いまの既定)
  const live = `${JSON.stringify({ type: "qt.session", id: "019b-thread-03" })}\n{"type":"qt.progress","note":"調査"}\n`;
  expect(codexSessionFrom("", live)).toBe("019b-thread-03");
  expect(codexSessionFrom("", "not json\n")).toBeNull();
  expect(codexSessionFrom("bad id;rm", "")).toBeNull();
});

it("終わった会話を App Server でアーカイブし、再利用の前に戻す", async () => {
  const { home, caps, lease, calls } = setup();
  writeFileSync(
    join(home, "events.jsonl"),
    `${JSON.stringify({ type: "thread.started", thread_id: "019a-thread-01" })}\n`,
  );
  await expect(archiveCodexThread(caps, lease)).resolves.toContain("記録がこの台に無い");
  mkdirSync(join(home, ".codex/sessions/2026/12/22"), { recursive: true });
  writeFileSync(join(home, ".codex/sessions/2026/12/22/rollout-019a-thread-01.jsonl"), "");
  await expect(archiveCodexThread(caps, lease)).resolves.toContain("アーカイブしました");
  await unarchiveCodexThread(caps, lease, "019a-thread-01");
  mkdirSync(join(home, ".codex/archived_sessions"), { recursive: true });
  writeFileSync(join(home, ".codex/archived_sessions/rollout-019a-thread-01.jsonl"), "");
  await unarchiveCodexThread(caps, lease, "019a-thread-01");
  expect(calls()).toMatchObject([
    { method: "thread/archive", params: { threadId: "019a-thread-01" } },
    { method: "thread/unarchive", params: { threadId: "019a-thread-01" } },
  ]);
});

it("人が使うタスクの会話は残し、アーカイブの失敗は理由を付けて返す", async () => {
  const kept = setup(false, "human");
  writeFileSync(join(kept.home, "session_id"), "019a-thread-01");
  await expect(archiveCodexThread(kept.caps, kept.lease)).resolves.toContain("残しました");
  const failing = setup(true);
  writeFileSync(join(failing.home, "session_id"), "019a-thread-01");
  mkdirSync(join(failing.home, ".codex/sessions"), { recursive: true });
  writeFileSync(join(failing.home, ".codex/sessions/rollout-019a-thread-01.jsonl"), "");
  await expect(archiveCodexThread(failing.caps, failing.lease)).rejects.toThrow("no rollout found");
  await expect(unarchiveCodexThread(failing.caps, failing.lease, "019a-thread-01")).resolves.toBe(
    undefined,
  );
});
