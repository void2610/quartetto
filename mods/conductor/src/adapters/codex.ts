// codex アダプター。Muse の非対話モード (codex exec) を使う。
// 公開ドキュメント (https://learn.chatgpt.com/docs/non-interactive-mode) 準拠:
// - `codex exec --json` は JSONL のイベント (thread.started / turn.* / item.* / error)
// - 最後のメッセージは -o <file> にも書かれる
// - 続きは `codex exec resume <SESSION_ID>` (作業フォルダと sandbox は引き継がれる)
// - exec では承認は聞かれない (-a never は効かない)。approval_policy="never" と sandbox を明示する
import type { AgentAdapter } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runShellOnHost, shellQuote } from "../host-shell.js";
import {
  type CliEvents,
  type HeadlessCliSpec,
  createHeadlessCliAdapter,
  parseCliEvents,
} from "./cli-common.js";
import { workDirShell } from "./workspace.js";

export function parseCodexEvents(text: string): CliEvents {
  return parseCliEvents(text, (out, ev) => {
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
  });
}

export const codexSpec: HeadlessCliSpec = {
  kind: "codex",
  label: "Codex",
  extraRules: [
    "- 書き込みは作業フォルダの中だけ (sandbox は workspace-write)。作業フォルダの .git はブランチの作成とコミットのために書き込める。外への書き込みは失敗するので、要る場合は報告に残す",
  ],
  async extraRunArgs(caps, lease, host, resumeSessionId) {
    // 続きは最初の実行の書き込める範囲を引き継ぐので、確かめもしない
    if (resumeSessionId) return "";
    // sandbox (workspace-write) は書き込める範囲の中でも .git を読み取り専用にするため、
    // git dir を --add-dir で書き込める範囲に足す。worktree では共通の git dir が別にあるので、
    // 違う場所ならそれも足す。共通の git dir は相対パスで返ることがあるので、
    // 作業フォルダ基準で絶対パスに直してから git dir と比べる
    const script = [
      `cd ${workDirShell(lease)} || exit 1`,
      "git rev-parse --absolute-git-dir || exit 1",
      "qt_common=$(git rev-parse --git-common-dir) || exit 1",
      `case "$qt_common" in /*) printf '%s\\n' "$qt_common" ;; *) (cd "$qt_common" && pwd -P) ;; esac`,
    ].join("\n");
    let result: Awaited<ReturnType<typeof runShellOnHost>>["result"];
    try {
      ({ result } = await runShellOnHost(caps, host, script, { timeoutMs: 30_000 }));
    } catch {
      return "";
    }
    // git のリポジトリでない作業フォルダでは足さず、従来どおり起こす
    if (result.exitCode !== 0) return "";
    const [gitDir, commonDir] = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!gitDir) return "";
    const dirs = commonDir && commonDir !== gitDir ? [gitDir, commonDir] : [gitDir];
    return dirs.map((dir) => `--add-dir ${shellQuote(dir)}`).join(" ");
  },
  runCommand(_lease, opts) {
    // モデルはエージェントの行の config.model。null なら既定 (ChatGPT の枠で使えるもの)。
    // 台の ~/.codex/config.toml の既定は書き換えないので、-m で毎回渡す
    const model = opts.model ?? "gpt-6.2-sol";
    if (opts.resumeSessionId) {
      // 続きは最初の実行の sandbox (書き込める範囲) を引き継ぐので --add-dir は足さない
      // (codex exec resume は --add-dir を受け付けない)
      return [
        opts.binaryShell,
        "exec",
        "resume",
        shellQuote(opts.resumeSessionId),
        "-m",
        shellQuote(model),
        "-s",
        "workspace-write",
        "-c",
        shellQuote('approval_policy="never"'),
        "--json",
        "-o",
        shellQuote(`${opts.dir}/last.txt`),
        `"$(cat ${shellQuote(`${opts.dir}/followup.txt`)})"`,
      ].join(" ");
    }
    // run.sh が作業フォルダへ cd 済みなので -C はその場所。-a never は exec では効かない
    return [
      opts.binaryShell,
      "exec",
      "-C",
      ".",
      "-m",
      shellQuote(model),
      "-s",
      "workspace-write",
      opts.extraArgs,
      "-c",
      shellQuote('approval_policy="never"'),
      "--json",
      "-o",
      shellQuote(`${opts.dir}/last.txt`),
      "--ephemeral",
      "-",
      "<",
      shellQuote(`${opts.dir}/brief.txt`),
    ]
      .filter(Boolean)
      .join(" ");
  },
  parseEvents: parseCodexEvents,
};

export function createCodexAdapter(caps: Caps): AgentAdapter {
  return createHeadlessCliAdapter(caps, codexSpec);
}
