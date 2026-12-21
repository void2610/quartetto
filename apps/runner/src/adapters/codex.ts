// 実行中は App Server の同じターンを指定し、exec で始めた会話は exec resume で再開する。
import type { AgentAdapter } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runShellOnHost, shellQuote } from "../host-shell.js";
import { isOrganizerLease, organizerTokenDir } from "../organizer-lease.js";
import {
  type CliEvents,
  type HeadlessCliSpec,
  createHeadlessCliAdapter,
  parseCliEvents,
} from "./cli-common.js";
import { DEFAULT_CODEX_MODEL, codexInput } from "./codex-rpc.js";
import { unarchiveCodexThread } from "./codex-thread.js";
import { workDirArgument } from "./workspace.js";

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
        out.note = item.text.trim().slice(0, 240) || out.note;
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
  input: codexInput,
  label: "Codex",
  extraRules: [
    "- 書き込みは作業フォルダの中だけ (sandbox は workspace-write)。作業フォルダの .git はブランチの作成とコミットのために書き込める。外への書き込みは失敗するので、要る場合は報告に残す",
  ],
  async extraRunArgs(caps, lease, host, resumeSessionId) {
    if (resumeSessionId) await unarchiveCodexThread(caps, lease, resumeSessionId);
    // exec resume だけは初回の書き込み範囲を引き継ぐ。App Server にはターンごとに渡す。
    if (resumeSessionId && !lease.lease.external_ref?.live_input) return "";
    // 整理役のトークンは作業フォルダの外のタスクごとのフォルダにあるので、そのフォルダだけを足す
    const tokenArg = isOrganizerLease(lease)
      ? `--add-dir "${organizerTokenDir(lease.lease.task_id)}"`
      : "";
    // sandbox は .git を読み取り専用にするので、git dir と共通の git dir を --add-dir で足す
    const script = [
      `cd ${workDirArgument(lease)} || exit 1`,
      "git rev-parse --absolute-git-dir || exit 1",
      "qt_common=$(git rev-parse --git-common-dir) || exit 1",
      `case "$qt_common" in /*) printf '%s\\n' "$qt_common" ;; *) (cd "$qt_common" && pwd -P) ;; esac`,
    ].join("\n");
    let result: Awaited<ReturnType<typeof runShellOnHost>>["result"];
    try {
      ({ result } = await runShellOnHost(caps, host, script, { timeoutMs: 30_000 }));
    } catch {
      return tokenArg;
    }
    // git のリポジトリでない作業フォルダでは git dir を足さず、従来どおり起こす
    if (result.exitCode !== 0) return tokenArg;
    const [gitDir, commonDir] = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!gitDir) return tokenArg;
    const dirs = commonDir && commonDir !== gitDir ? [gitDir, commonDir] : [gitDir];
    return [...dirs.map((dir) => `--add-dir ${shellQuote(dir)}`), tokenArg]
      .filter(Boolean)
      .join(" ");
  },
  runCommand(_lease, opts) {
    // モデルはエージェントの行の config.model。null なら既定 (ChatGPT の枠で使えるもの)。
    // 台の ~/.codex/config.toml の既定は書き換えないので、-m で毎回渡す
    const model = opts.model ?? DEFAULT_CODEX_MODEL;
    if (opts.resumeSessionId) {
      // resume は -s を受け付けないので sandbox は -c で渡し、書き込める範囲は初回を引き継ぐ
      return [
        opts.binaryShell,
        "exec",
        "resume",
        shellQuote(opts.resumeSessionId),
        "-m",
        shellQuote(model),
        "-c",
        shellQuote('sandbox_mode="workspace-write"'),
        "-c",
        shellQuote("sandbox_workspace_write.network_access=true"),
        "-c",
        shellQuote('approval_policy="never"'),
        "--json",
        "-o",
        shellQuote(`${opts.dir}/last.txt`),
        `- < ${shellQuote(`${opts.dir}/followup.txt`)}`,
      ].join(" ");
    }
    // run.sh が cd 済みなので -C はその場所。network_access は push と依存取得のため、--ephemeral は resume のため付けない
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
      shellQuote("sandbox_workspace_write.network_access=true"),
      "-c",
      shellQuote('approval_policy="never"'),
      "--json",
      "-o",
      shellQuote(`${opts.dir}/last.txt`),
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
