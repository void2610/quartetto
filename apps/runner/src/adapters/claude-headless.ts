import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import {
  type AgentAdapter,
  type LeaseWithContext,
  leaseConfigString,
  qtBranchName,
  requireBranchPolicy,
} from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { shellQuote } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import { workerPluginDirArg, workerPluginDirOf, workerSettingsShell } from "./claude-settings.js";
import {
  type CliEvents,
  type CliRunOptions,
  type HeadlessCliSpec,
  createHeadlessCliAdapter,
  parseCliEvents,
} from "./cli-common.js";
import {
  baseShell,
  branchSlug,
  branchSwitchShell,
  dirtyCheckShell,
  restoreBaseShell,
} from "./workspace-git.js";
import { localPaths, projectLocalsOf, runOnLeaseHost } from "./workspace.js";

/** Mac で優先する、版の番号を含まない claude の写し ($HOME から) */
export const CLAUDE_FIXED_PATH = ".local/libexec/claude-code/claude";

function toolNote(block: { name?: unknown; input?: unknown }): string | null {
  if (typeof block.name !== "string") return null;
  const input = (block.input ?? {}) as Record<string, unknown>;
  const detail = [input.description, input.command, input.file_path, input.pattern].find(
    (v) => typeof v === "string" && v,
  ) as string | undefined;
  return (detail ? `${block.name}: ${detail}` : block.name).slice(0, 120);
}

export function parseHeadlessClaudeEvents(
  text: string,
  authError: (source: string) => string | null,
): CliEvents {
  return parseCliEvents(text, (out, ev) => {
    if (typeof ev.session_id === "string" && ev.session_id) out.sessionId = ev.session_id;
    if (ev.type === "system" && ev.subtype === "init") {
      out.finalText = null;
      if (typeof ev.apiKeySource === "string") out.errorText ??= authError(ev.apiKeySource);
    } else if (ev.type === "assistant") {
      const content = (ev.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) return;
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
  });
}

export const claudeInput: NonNullable<HeadlessCliSpec["input"]> = {
  message: (content) => ({
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: { role: "user", content },
  }),
  idField: "uuid",
  acknowledgements: [
    ...(["queued", "started", "completed"] as const).map((phase) => ({
      match: { type: "command_lifecycle", state: phase },
      idField: "command_uuid",
      phase,
    })),
    { match: { type: "user", isReplay: true }, idField: "uuid", phase: "started" },
  ],
  complete: { type: "result" },
};

// 親が使う接続先や鍵を別の契約・提供先に持ち込まない。
export const clearClaudeEnvironment = [
  "unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL",
  "unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY ANTHROPIC_CUSTOM_HEADERS",
  "unset ANTHROPIC_MODEL ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL",
].join("; ");

export function claudeInvocation(
  lease: LeaseWithContext,
  opts: CliRunOptions,
  model: string | null,
  permissions: "acceptEdits" | "bypassPermissions" = "bypassPermissions",
) {
  const promptFile = opts.resumeSessionId ? "followup.txt" : "brief.txt";
  return [
    opts.binaryShell,
    "-p --output-format stream-json --verbose --input-format stream-json --replay-user-messages",
    `--permission-mode ${permissions}`,
    `--settings "${localPaths(lease).settings}"`,
    // user スコープに入れず、この Worker の claude だけに quartetto-worker を読み込ませる
    workerPluginDirArg(lease),
    model ? `--model ${shellQuote(model)}` : "",
    opts.resumeSessionId ? `--resume ${shellQuote(opts.resumeSessionId)}` : "",
    `< ${shellQuote(`${opts.dir}/${promptFile}.json`)}`,
  ]
    .filter(Boolean)
    .join(" ");
}
export function createHeadlessClaude(
  caps: Caps,
  spec: HeadlessCliSpec,
  modelFor: (lease: LeaseWithContext, requested: string) => string,
): AgentAdapter {
  const base = createHeadlessCliAdapter(caps, spec);
  const ssh = (lease: LeaseWithContext, script: string) => runOnLeaseHost(caps, lease, script);

  return {
    ...base,

    async start(lease, brief, options) {
      const host = leaseConfigString(lease, "ssh_host");
      const locals = projectLocalsOf(lease.project.config);
      if (locals.length > 0 && !locals.some((local) => local.host === host)) {
        throw new Error(
          `このプロジェクトは ${locals.map((local) => local.host).join("・")} でしか動かせません (エージェント ${host})`,
        );
      }
      const taskId = lease.lease.task_id;
      if (!taskId) throw new Error("lease に task_id がありません");
      const model = modelFor(lease, options?.model ?? "");
      // 設定を書くスクリプトへそのまま埋め込むので、別名や ID に使う文字だけを通す (提供元のモデル名の / と : を含む)
      if (!/^[A-Za-z0-9._[\]\/:@-]*$/.test(model)) {
        throw new Error(`モデル名が不正です: ${model}`);
      }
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
          ...workerSettingsShell(paths, branch, model, workerPluginDirOf(lease)),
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
      const workdir = out.match(/QT_WORKDIR=(.*)/)?.[1]?.trim();
      const checkout = { ...(workdir ? { workdir } : {}), branch, branch_created: makeBranch };
      const beforeLaunch = options?.beforeLaunch;
      const started = await base.start(lease, brief, {
        ...options,
        model: model || undefined,
        ...(beforeLaunch ? { beforeLaunch: (ref) => beforeLaunch({ ...ref, ...checkout }) } : {}),
      });
      return { external_ref: { ...started.external_ref, ...checkout } };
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
