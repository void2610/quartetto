import { API_AUTH_ENVS } from "@quartetto/core/pure/agents-hosts";
// Conductor と同じ契約枠を使わないよう API キーで claude -p を裏に走らせる。config.base_url のある行は Anthropic 互換の提供元につなぐ
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import {
  type AgentAdapter,
  type LeaseWithContext,
  leaseConfigNullable,
  leaseConfigOptional,
  leaseConfigString,
  qtBranchName,
  requireBranchPolicy,
} from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { shellQuote, shellQuoteHomePath } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import { workerPluginDirArg, workerPluginDirOf, workerSettingsShell } from "./claude-settings.js";
import {
  type CliEvents,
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

/** 鍵で動いたことを示す init の apiKeySource (config.auth_env の 2 つ)。ほかの値は契約のログイン */
const API_KEY_SOURCES = new Set<string>(API_AUTH_ENVS);

/** claude-sdk-chat の設定かどうか。そうでなければ、ファイルの中身そのものが鍵 */
function isSdkChatConfig(path: string): boolean {
  return /(^|\/)claude-sdk-chat\/config\.json$/.test(path);
}

/** 提供元の接続先 (config.base_url)。無ければ Anthropic */
function baseUrlOf(lease: LeaseWithContext): string | null {
  return leaseConfigOptional(lease, "base_url");
}

/** 提供元の行のモデル (config.model 必須)。work_kind の別名は提供元に通らないので補わずに投げる */
function providerModelOf(lease: LeaseWithContext): string {
  const model = leaseConfigNullable(lease, "model");
  if (!model) {
    throw new Error("base_url のある提供先の行には model が要ります");
  }
  return model;
}

function apiModel(lease: LeaseWithContext, requested: string): string {
  return baseUrlOf(lease) ? providerModelOf(lease) : requested;
}

/** ~/ で始まるパスを、ホストのシェルで $HOME を展開する形にする */
function hostPath(path: string): string {
  if (!/^[A-Za-z0-9._/~-]+$/.test(path)) throw new Error(`パスに使えない文字があります: ${path}`);
  return shellQuoteHomePath(path);
}

function toolNote(block: { name?: unknown; input?: unknown }): string | null {
  if (typeof block.name !== "string") return null;
  const input = (block.input ?? {}) as Record<string, unknown>;
  const detail = [input.description, input.command, input.file_path, input.pattern].find(
    (v) => typeof v === "string" && v,
  ) as string | undefined;
  return (detail ? `${block.name}: ${detail}` : block.name).slice(0, 120);
}

export function parseClaudeStreamEvents(text: string, lease?: LeaseWithContext): CliEvents {
  // Bearer 認証の互換 API は鍵を渡していても Claude Code が apiKeySource を none と報告する。
  const bearer =
    !!lease &&
    !!baseUrlOf(lease) &&
    leaseConfigOptional(lease, "auth_env") === "ANTHROPIC_AUTH_TOKEN";
  return parseCliEvents(text, (out, ev) => {
    if (typeof ev.session_id === "string" && ev.session_id) out.sessionId = ev.session_id;
    if (ev.type === "system" && ev.subtype === "init") {
      // 契約のログインで動いたら API の枠を使っていないので、続けさせず失敗として出す
      out.finalText = null;
      if (
        typeof ev.apiKeySource === "string" &&
        !API_KEY_SOURCES.has(ev.apiKeySource) &&
        !(bearer && ev.apiKeySource === "none")
      ) {
        out.errorText = `API キーでなく ${ev.apiKeySource} で動きました`;
      }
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

export const claudeApiSpec: HeadlessCliSpec = {
  kind: "claude-api",
  input: {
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
  },
  label: "Claude（API）",
  extraRules: [
    "- 権限は事前に全て許可済み。確認を求める文を出しても返事は来ないので、そのまま進める",
    "- claude.ai の道具 (Artifact・リモートのセッション) は無い。画像や文書はファイルのパスを報告に書く",
  ],
  runCommand(lease, opts) {
    const keyName = leaseConfigString(lease, "api_key_file");
    // 提供先の行は鍵のファイルの名前だけを持つ。パスで書かれた古い行はそのまま読む
    const keyFileRaw = keyName.includes("/") ? keyName : `~/.config/quartetto/keys/${keyName}`;
    const keyFile = hostPath(keyFileRaw);
    const baseUrl = baseUrlOf(lease);
    const authEnv = leaseConfigOptional(lease, "auth_env") ?? "ANTHROPIC_API_KEY";
    if (!API_KEY_SOURCES.has(authEnv)) {
      throw new Error(`config.auth_env が不正です: ${authEnv}`);
    }
    const promptFile = opts.resumeSessionId ? "followup.txt" : "brief.txt";
    // 提供元の行では継いだ Anthropic の鍵を外し、選んだ変数にだけ提供元の鍵と config.model を渡す
    const providerModel = baseUrl ? providerModelOf(lease) : null;
    const env = baseUrl
      ? [
          "env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN",
          `ANTHROPIC_BASE_URL=${shellQuote(baseUrl)}`,
          `${authEnv}="$KEY"`,
          `ANTHROPIC_MODEL=${shellQuote(providerModel as string)}`,
          `ANTHROPIC_DEFAULT_OPUS_MODEL=${shellQuote(providerModel as string)}`,
          `ANTHROPIC_DEFAULT_SONNET_MODEL=${shellQuote(providerModel as string)}`,
          `ANTHROPIC_DEFAULT_HAIKU_MODEL=${shellQuote(providerModel as string)}`,
          "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        ]
      : authEnv === "ANTHROPIC_API_KEY"
        ? ["env -u CLAUDE_CODE_OAUTH_TOKEN", 'ANTHROPIC_API_KEY="$KEY"']
        : ["env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY", 'ANTHROPIC_AUTH_TOKEN="$KEY"'];
    const model = providerModel ?? opts.model;
    const claude = [
      ...env,
      opts.binaryShell,
      "-p --output-format stream-json --verbose --input-format stream-json --replay-user-messages",
      "--permission-mode bypassPermissions",
      `--settings "${localPaths(lease).settings}"`,
      // user スコープに入れず、この Worker の claude だけに quartetto-worker を読み込ませる
      workerPluginDirArg(lease),
      model ? `--model ${shellQuote(model)}` : "",
      opts.resumeSessionId ? `--resume ${shellQuote(opts.resumeSessionId)}` : "",
      `< ${shellQuote(`${opts.dir}/${promptFile}.json`)}`,
    ]
      .filter(Boolean)
      .join(" ");
    // 鍵は台のファイルから実行のたびに読む。claude-sdk-chat の設定は plutil、それ以外は中身そのもの (空白は tr で落とす)
    const readKey = isSdkChatConfig(keyFileRaw)
      ? `plutil -extract apiKey raw -o - ${keyFile} 2>/dev/null`
      : `tr -d '[:space:]' < ${keyFile} 2>/dev/null`;
    return [
      `{ KEY=$(${readKey})`,
      `if [ -z "$KEY" ]; then echo "API キーを ${keyFile.replace(/"/g, "")} から読めません" >&2; (exit 96)`,
      `else ${claude}`,
      "fi; }",
    ].join("; ");
  },
  parseEvents: parseClaudeStreamEvents,
};

export function createClaudeApiAdapter(caps: Caps): AgentAdapter {
  const base = createHeadlessCliAdapter(caps, claudeApiSpec);
  const ssh = (lease: LeaseWithContext, script: string) => runOnLeaseHost(caps, lease, script);

  return {
    ...base,
    modelForAssignment: apiModel,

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
      // 提供元の行では config.model で動かす (work_kind の別名は提供元に通らない)
      const model = apiModel(lease, options?.model ?? "");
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
