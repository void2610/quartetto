// Conductor と同じ契約枠を使わないよう、claude-sdk-chat の API キー (Claude Platform の使用量) で claude -p を裏に走らせる
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import {
  type ExecutorAdapter,
  type LeaseWithContext,
  executorConfigString,
  qtBranchName,
  requireBranchPolicy,
} from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { shellQuote } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import {
  baseShell,
  branchSlug,
  branchSwitchShell,
  dirtyCheckShell,
  localPaths,
  projectLocalsOf,
  restoreBaseShell,
  runOnLeaseHost,
  workerSettingsShell,
} from "./claude-local.js";
import { type CliEvents, type HeadlessCliSpec, createHeadlessCliAdapter } from "./cli-common.js";

/** API キーで動いたことを示す init の apiKeySource。ほかの値は契約のログインで動いている */
const API_KEY_SOURCE = "ANTHROPIC_API_KEY";

/** ~/ で始まるパスを、ホストのシェルで $HOME を展開する形にする */
function hostPath(path: string): string {
  if (!/^[A-Za-z0-9._/~-]+$/.test(path)) throw new Error(`パスに使えない文字があります: ${path}`);
  return path.startsWith("~/") ? `"$HOME"/${shellQuote(path.slice(2))}` : shellQuote(path);
}

function toolNote(block: { name?: unknown; input?: unknown }): string | null {
  if (typeof block.name !== "string") return null;
  const input = (block.input ?? {}) as Record<string, unknown>;
  const detail = [input.description, input.command, input.file_path, input.pattern].find(
    (v) => typeof v === "string" && v,
  ) as string | undefined;
  return (detail ? `${block.name}: ${detail}` : block.name).slice(0, 120);
}

export function parseClaudeStreamEvents(text: string): CliEvents {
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
    if (typeof ev.session_id === "string" && ev.session_id) out.sessionId = ev.session_id;
    if (ev.type === "system" && ev.subtype === "init") {
      // 契約のログインで動いたら API の枠を使っていないので、続けさせず失敗として出す
      if (typeof ev.apiKeySource === "string" && ev.apiKeySource !== API_KEY_SOURCE) {
        out.errorText = `API キーでなく ${ev.apiKeySource} で動きました`;
      }
    } else if (ev.type === "assistant") {
      const content = (ev.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as { type?: unknown; text?: unknown; name?: unknown }[]) {
        if (block.type === "tool_use") out.note = toolNote(block) ?? out.note;
        else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          out.note = block.text.trim().slice(0, 120);
        }
      }
    } else if (ev.type === "result") {
      const result = typeof ev.result === "string" ? ev.result : null;
      if (ev.is_error === true || ev.subtype !== "success") {
        out.errorText = result || (typeof ev.subtype === "string" ? ev.subtype : "error");
      } else if (!out.errorText) {
        out.finalText = result;
      }
    }
  }
  return out;
}

export const claudeApiSpec: HeadlessCliSpec = {
  kind: "claude-api",
  label: "Claude（API）",
  extraRules: [
    "- 権限は事前に全て許可済み。確認を求める文を出しても返事は来ないので、そのまま進める",
    "- claude.ai の道具 (Artifact・リモートのセッション) は無い。画像や文書はファイルのパスを報告に書く",
  ],
  takesClaudeModel: true,
  runCommand(lease, opts) {
    const keyFile = hostPath(executorConfigString(lease.executor, "api_key_file"));
    const promptFile = opts.resumeSessionId ? "followup.txt" : "brief.txt";
    const claude = [
      "env -u CLAUDE_CODE_OAUTH_TOKEN",
      'ANTHROPIC_API_KEY="$KEY"',
      hostPath(opts.binary),
      "-p --output-format stream-json --verbose",
      "--permission-mode bypassPermissions",
      `--settings "${localPaths(lease).settings}"`,
      opts.model ? `--model ${shellQuote(opts.model)}` : "",
      opts.resumeSessionId ? `--resume ${shellQuote(opts.resumeSessionId)}` : "",
      `< ${shellQuote(`${opts.dir}/${promptFile}`)}`,
    ]
      .filter(Boolean)
      .join(" ");
    // キーはホストの claude-sdk-chat の設定から実行のたびに読み、Conductor にもログにも出さない
    return [
      `{ KEY=$(plutil -extract apiKey raw -o - ${keyFile} 2>/dev/null)`,
      `if [ -z "$KEY" ]; then echo "API キーを ${keyFile.replace(/"/g, "")} から読めません" >&2; (exit 96)`,
      `else ${claude}`,
      "fi; }",
    ].join("; ");
  },
  parseEvents: parseClaudeStreamEvents,
};

export function createClaudeApiAdapter(caps: Caps): ExecutorAdapter {
  const base = createHeadlessCliAdapter(caps, claudeApiSpec);
  const ssh = (lease: LeaseWithContext, script: string) => runOnLeaseHost(caps, lease, script);

  return {
    ...base,

    async start(lease, brief, options) {
      const host = executorConfigString(lease.executor, "ssh_host");
      const locals = projectLocalsOf(lease.project.config);
      if (locals.length > 0 && !locals.some((local) => local.host === host)) {
        throw new Error(
          `このプロジェクトは ${locals.map((local) => local.host).join("・")} でしか動かせません (実行先 ${host})`,
        );
      }
      const taskId = lease.lease.task_id;
      if (!taskId) throw new Error("lease に task_id がありません");
      const model = options?.model ?? "";
      // 設定を書くスクリプトへそのまま埋め込むので、別名や ID に使う文字だけを通す
      if (!/^[A-Za-z0-9._[\]-]*$/.test(model)) throw new Error(`モデル名が不正です: ${model}`);
      const branch = parseBriefHeaders(brief).branch ?? qtBranchName(taskId, branchSlug(lease));
      const policy = requireBranchPolicy(lease.project.config, lease.project.id);
      const makeBranch = branch !== policy.base;
      const paths = localPaths(lease);
      const git = `git -C "${paths.repoDir}"`;
      const out = await ssh(
        lease,
        [
          "set -e",
          `mkdir -p "${paths.stateDir}"`,
          `if [ ! -d "${paths.repoDir}/.git" ]; then echo "${paths.repoDir} に ${paths.repo} の clone がありません" >&2; exit 4; fi`,
          baseShell(policy.base),
          ...dirtyCheckShell(git, branch),
          ...branchSwitchShell(git, branch, makeBranch),
          ...workerSettingsShell(paths, branch, model),
          `printf 'QT_WORKDIR=%s\\n' "$(cd "${paths.repoDir}" && pwd)"`,
        ].join("\n"),
      );
      const dirty = out.match(/QT_DIRTY changes=(\d+)/);
      if (dirty) {
        throw new HubRequestError(
          409,
          "needs_input",
          `${paths.repoDir} に未コミットの変更が ${dirty[1]} 件あるため起動しませんでした。変更を片付けてから始め直してください`,
        );
      }
      const started = await base.start(lease, brief, options);
      const workdir = out.match(/QT_WORKDIR=(.*)/)?.[1]?.trim();
      return {
        external_ref: {
          ...started.external_ref,
          ...(workdir ? { workdir } : {}),
          branch,
          branch_created: makeBranch,
        },
      };
    },

    async cancel(lease) {
      await base.cancel(lease);
      await ssh(lease, `rm -f "${localPaths(lease).settings}"`).catch(() => undefined);
    },

    // 未 push の確かめと一体のプロセスの片付けは、後片付けの段 (lifecycle-steps.ts) が close の前に行う
    async close(lease) {
      await base.cancel(lease);
      const paths = localPaths(lease);
      await ssh(
        lease,
        [
          `rm -f "${paths.settings}"`,
          ...restoreBaseShell(lease, `git -C "${paths.repoDir}"`),
          "echo QT_CLOSED",
        ].join("\n"),
      );
    },
  };
}
