import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LeaseWithContext, adapterKindOf } from "@quartetto/core/pure/worker";
import { expect, it } from "vitest";
import { claudeCliSpec } from "../src/adapters/claude-cli.js";
import { AGENT_CONFIG, CLI_TEST_PATH, PROJECT_CONFIG } from "./fixtures.js";

function context(): LeaseWithContext {
  return {
    lease: {
      id: "lse_0000000000000000",
      external_ref: { runner_request_id: "one" },
      task_id: "tsk_0000000000000001",
    },
    agent: { id: "worker", kind: "claude", config: {} },
    host: {
      id: "mac-a",
      start: "relay",
      access_policy: null,
      config: AGENT_CONFIG["claude-local"],
    },
    worker: { id: "worker", kind: "claude-local", config: {}, capabilities: [] },
    project: { id: "example", repo: "example/test", config: PROJECT_CONFIG },
  };
}

it("Runner だけが契約の CLI を使い、Mod の選択には影響しない", () => {
  const ctx = context();
  expect(adapterKindOf(ctx)).toBe("claude-cli");
  ctx.lease.external_ref = {};
  expect(adapterKindOf(ctx)).toBe("claude-local");
  if (ctx.host) ctx.host.start = "container";
  expect(adapterKindOf(ctx)).toBe("claude-cloud");
});

it.each([
  "{}",
  "invalid",
  '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}',
  '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"bedrock"}',
])("契約を確認できない場合は入力を渡さない %s", (auth) => {
  const dir = mkdtempSync(join(tmpdir(), "qt-cli-"));
  try {
    const binary = join(dir, "claude");
    writeFileSync(
      binary,
      `#!/bin/sh
if [ "$1" = auth ]; then echo '${auth}'; exit 0; fi
touch "$HOME/request"`,
      { mode: 0o700 },
    );
    writeFileSync(join(dir, "brief.txt.json"), "{}");
    const script = claudeCliSpec.runCommand(context(), {
      binary,
      binaryShell: '"$qt_bin"',
      dir,
      model: "sonnet",
      extraArgs: "",
      resumeSessionId: null,
    });
    const result = spawnSync("/bin/sh", ["-c", script], {
      env: { HOME: dir, qt_bin: binary, PATH: CLI_TEST_PATH },
      encoding: "utf8",
    });
    expect(result.status).toBe(96);
    expect(result.stderr).toContain("契約");
    expect(existsSync(join(dir, "request"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("契約以外の認証を示すイベントを成功扱いしない", () => {
  expect(
    claudeCliSpec.parseEvents(
      JSON.stringify({ type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" }),
    ).errorText,
  ).toContain("契約");
});
