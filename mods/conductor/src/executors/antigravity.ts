// antigravity アダプター。Antigravity CLI (agy) のヘッドレスモードを使う。
// 公開ドキュメント (https://antigravity.google/docs/cli/headless/) 準拠:
// - `agy -p <prompt> --output-format stream-json` は NDJSON (init / step_update / result)
// - result.status は SUCCESS / ERROR / CANCELED / INTERRUPTED / INVALID / WAITING / RUNNING
// - 続きは `--conversation <conversation_id>`
// - 無人では承認を得られないため --dangerously-skip-permissions で事前に全て許可する
import type { ExecutorAdapter } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { shellQuote } from "../host-shell.js";
import { type CliEvents, type HeadlessCliSpec, createHeadlessCliAdapter } from "./cli-common.js";

export function parseAntigravityEvents(text: string): CliEvents {
  const out: CliEvents = {
    sessionId: null,
    finalText: null,
    errorText: null,
    waiting: false,
    note: null,
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.event === "init" && typeof ev.conversation_id === "string") {
      out.sessionId = ev.conversation_id;
    } else if (ev.event === "step_update") {
      const step = ev.step_update as { step_type?: unknown; tool_name?: unknown } | undefined;
      if (typeof step?.step_type === "string") {
        out.note =
          step.step_type === "tool" && typeof step.tool_name === "string"
            ? step.tool_name.slice(0, 120)
            : step.step_type.slice(0, 120);
      }
    } else if (ev.event === "result") {
      const result = ev.result as
        | { status?: unknown; response?: unknown; error?: unknown; conversation_id?: unknown }
        | undefined;
      if (typeof result?.conversation_id === "string" && result.conversation_id) {
        out.sessionId = result.conversation_id;
      }
      const status = typeof result?.status === "string" ? result.status : "";
      const response = typeof result?.response === "string" ? result.response : null;
      if (status === "SUCCESS") {
        out.finalText = response;
        out.errorText = null;
        out.waiting = false;
      } else if (status === "WAITING") {
        out.waiting = true;
        out.finalText = response;
      } else if (status) {
        out.errorText =
          typeof result?.error === "string" && result.error
            ? result.error
            : `${status}${response ? `: ${response}` : ""}`;
      }
    }
  }
  return out;
}

export const antigravitySpec: HeadlessCliSpec = {
  kind: "antigravity",
  label: "Antigravity",
  extraRules: [
    "- 権限は事前に全て許可済み。確認を求める文を出しても返事は来ないので、そのまま進める",
  ],
  macGuiSession: true,
  macFixedPath: ".local/libexec/antigravity-cli/antigravity",
  runCommand(_lease, opts) {
    const model = opts.model ? ` --model ${shellQuote(opts.model)}` : "";
    const promptFile = opts.resumeSessionId ? "followup.txt" : "brief.txt";
    const resume = opts.resumeSessionId
      ? ` --conversation ${shellQuote(opts.resumeSessionId)}`
      : "";
    return [
      // Homebrew の agy (ラッパー) が付ける変数。写しの本体を直接動かすときも自己更新させない
      "AGY_CLI_DISABLE_AUTO_UPDATE=true",
      opts.binaryShell,
      `-p "$(cat ${shellQuote(`${opts.dir}/${promptFile}`)})"`,
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      model.trim(),
      resume.trim(),
    ]
      .filter(Boolean)
      .join(" ");
  },
  parseEvents: parseAntigravityEvents,
};

export function createAntigravityAdapter(caps: Caps): ExecutorAdapter {
  return createHeadlessCliAdapter(caps, antigravitySpec);
}
