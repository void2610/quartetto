// codex アダプター。Muse の非対話モード (codex exec) を使う。
// 公開ドキュメント (https://learn.chatgpt.com/docs/non-interactive-mode) 準拠:
// - `codex exec --json` は JSONL のイベント (thread.started / turn.* / item.* / error)
// - 最後のメッセージは -o <file> にも書かれる
// - 続きは `codex exec resume <SESSION_ID>` (作業フォルダと sandbox は引き継がれる)
// - exec では承認は聞かれない。sandbox は workspace-write を明示する
import type { ExecutorAdapter } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { shellQuote } from "../host-shell.js";
import { type CliEvents, type HeadlessCliSpec, createHeadlessCliAdapter } from "./cli-common.js";

export function parseCodexEvents(text: string): CliEvents {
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
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "thread.started" && typeof ev.thread_id === "string") {
      out.sessionId = ev.thread_id;
    } else if (type === "error") {
      out.errorText = typeof ev.message === "string" ? ev.message : "error";
    } else if (type === "turn.failed") {
      const err = ev.error as { message?: unknown } | undefined;
      out.errorText = typeof err?.message === "string" ? err.message : "turn.failed";
    } else if (type === "item.completed") {
      const item = ev.item as { type?: unknown; text?: unknown; command?: unknown } | undefined;
      if (item?.type === "agent_message" && typeof item.text === "string") {
        out.finalText = item.text;
        out.note = null;
      } else if (item?.type === "command_execution" && typeof item.command === "string") {
        out.note = item.command.slice(0, 120);
      }
    } else if (type === "item.started") {
      const item = ev.item as { type?: unknown; command?: unknown } | undefined;
      if (item?.type === "command_execution" && typeof item.command === "string") {
        out.note = item.command.slice(0, 120);
      }
    }
  }
  return out;
}

export const codexSpec: HeadlessCliSpec = {
  kind: "codex",
  label: "Codex",
  binary: "codex",
  extraRules: [
    "- 書き込みは作業フォルダの中だけ (sandbox は workspace-write)。外への書き込みは失敗するので、要る場合は報告に残す",
  ],
  runCommand(_lease, opts) {
    const model = opts.model ? ` --model ${shellQuote(opts.model)}` : "";
    if (opts.resumeSessionId) {
      return [
        shellQuote(opts.binary),
        "exec",
        "resume",
        shellQuote(opts.resumeSessionId),
        "--json",
        `-o ${shellQuote(`${opts.dir}/last.txt`)}`,
        `"$(cat ${shellQuote(`${opts.dir}/followup.txt`)})"`,
      ].join(" ");
    }
    return [
      shellQuote(opts.binary),
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      model.trim(),
      `-o ${shellQuote(`${opts.dir}/last.txt`)}`,
      "-",
      `< ${shellQuote(`${opts.dir}/brief.txt`)}`,
    ]
      .filter(Boolean)
      .join(" ");
  },
  parseEvents: parseCodexEvents,
};

export function createCodexAdapter(caps: Caps): ExecutorAdapter {
  return createHeadlessCliAdapter(caps, codexSpec);
}
