import type { AgentAdapter } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { shellQuote } from "../host-shell.js";
import {
  CLAUDE_FIXED_PATH,
  claudeInput,
  claudeInvocation,
  clearClaudeEnvironment,
  createHeadlessClaude,
  parseHeadlessClaudeEvents,
} from "./claude-headless.js";
import type { HeadlessCliSpec } from "./cli-common.js";

// init は最初の要求を送った後にも届くため、課金先は起動前に同じ CLI で確かめる。
const subscription = [
  "import json,sys",
  "auth=json.load(sys.stdin)",
  'sys.exit(0 if auth.get("loggedIn") is True and auth.get("authMethod") == "claude.ai" and auth.get("apiProvider") == "firstParty" else 1)',
].join("; ");

export const claudeCliSpec: HeadlessCliSpec = {
  kind: "claude-cli",
  binary: "claude",
  macFixedPath: CLAUDE_FIXED_PATH,
  label: "Claude",
  input: claudeInput,
  extraRules: [],
  runCommand(lease, opts) {
    if (lease.provider || lease.lease.provider_id)
      throw new Error("契約利用には API 提供先を指定できません");
    return [
      `{ ${clearClaudeEnvironment}`,
      `if "$qt_bin" auth status --json 2>/dev/null | python3 -I -c ${shellQuote(subscription)} 2>/dev/null`,
      `then ${claudeInvocation(lease, opts, opts.model, "acceptEdits")}`,
      'else echo "Claude Code の契約でログインしていることを確認できません" >&2; (exit 96)',
      "fi; }",
    ].join("; ");
  },
  parseEvents(text) {
    return parseHeadlessClaudeEvents(text, (source) =>
      ["none", "oauth", "claude.ai"].includes(source) ? null : "契約以外の認証元が指定されています",
    );
  },
};

export function createClaudeCliAdapter(caps: Caps): AgentAdapter {
  return createHeadlessClaude(caps, claudeCliSpec, (_, requested) => requested);
}
