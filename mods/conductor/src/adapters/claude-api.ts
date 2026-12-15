import { API_AUTH_ENVS, validProviderKeyFile } from "@quartetto/core/pure/agents-hosts";
// Conductor と同じ契約枠を使わないよう API キーで claude -p を裏に走らせる。config.base_url のある行は Anthropic 互換の提供元につなぐ
import {
  type AgentAdapter,
  type LeaseWithContext,
  leaseConfigNullable,
  leaseConfigOptional,
  leaseConfigString,
} from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { connectionFileShell, shellQuote, shellQuoteHomePath } from "../host-shell.js";
import {
  claudeInput,
  claudeInvocation,
  clearClaudeEnvironment,
  createHeadlessClaude,
  parseHeadlessClaudeEvents,
} from "./claude-headless.js";
import type { CliEvents, HeadlessCliSpec } from "./cli-common.js";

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

export function parseClaudeStreamEvents(text: string, lease?: LeaseWithContext): CliEvents {
  // Bearer 認証の互換 API は鍵を渡していても Claude Code が apiKeySource を none と報告する。
  const bearer =
    !!lease &&
    !!baseUrlOf(lease) &&
    leaseConfigOptional(lease, "auth_env") === "ANTHROPIC_AUTH_TOKEN";
  return parseHeadlessClaudeEvents(text, (source) =>
    API_KEY_SOURCES.has(source) || (bearer && source === "none")
      ? null
      : `API キーでなく ${source} で動きました`,
  );
}

export const claudeApiSpec: HeadlessCliSpec = {
  kind: "claude-api",
  input: claudeInput,
  label: "Claude（API）",
  extraRules: [
    "- 権限は事前に全て許可済み。確認を求める文を出しても返事は来ないので、そのまま進める",
    "- claude.ai の道具 (Artifact・リモートのセッション) は無い。画像や文書はファイルのパスを報告に書く",
  ],
  runCommand(lease, opts) {
    const keyName = leaseConfigString(lease, "api_key_file");
    if (!validProviderKeyFile(keyName)) throw new Error("config.api_key_file が不正です");
    const explicit = keyName.includes("/");
    const keyFile = explicit ? hostPath(keyName) : `"$qt_config_dir/providers/${keyName}"`;
    const baseUrl = baseUrlOf(lease);
    const authEnv = leaseConfigOptional(lease, "auth_env") ?? "ANTHROPIC_API_KEY";
    if (!API_KEY_SOURCES.has(authEnv)) {
      throw new Error(`config.auth_env が不正です: ${authEnv}`);
    }
    // 提供元の行では継いだ Anthropic の鍵を外し、選んだ変数にだけ提供元の鍵と config.model を渡す
    const providerModel = baseUrl ? providerModelOf(lease) : null;
    const env = [`${authEnv}="$KEY"`];
    if (baseUrl && providerModel) {
      env.push(
        `ANTHROPIC_BASE_URL=${shellQuote(baseUrl)}`,
        ...["MODEL", "DEFAULT_OPUS_MODEL", "DEFAULT_SONNET_MODEL", "DEFAULT_HAIKU_MODEL"].map(
          (name) => `ANTHROPIC_${name}=${shellQuote(providerModel)}`,
        ),
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      );
    }
    // env コマンドの引数には鍵を載せず、シェルの代入で子プロセスに渡す。
    const claude = [...env, claudeInvocation(lease, opts, providerModel ?? opts.model)].join(" ");
    // 鍵は台のファイルから実行のたびに読む。claude-sdk-chat の設定は plutil、それ以外は中身そのもの (空白は tr で落とす)
    const raw = (file: string) => `tr -d '[:space:]' < ${file} 2>/dev/null`;
    // 専用の置き場にファイルが無い場合だけ、旧設定の鍵を使う。
    const readKey = isSdkChatConfig(keyName)
      ? `plutil -extract apiKey raw -o - ${keyFile} 2>/dev/null`
      : explicit
        ? raw(keyFile)
        : `qt_config_dir=$(dirname "${connectionFileShell}") && if [ -e ${keyFile} ]; then ${raw(keyFile)}; else ${raw(`"$qt_config_dir/keys/${keyName}"`)}; fi`;
    return [
      `{ ${clearClaudeEnvironment}; KEY=$(${readKey})`,
      `if [ -z "$KEY" ]; then echo "API キーを読めません" >&2; (exit 96)`,
      `else ${claude}`,
      "fi; }",
    ].join("; ");
  },
  parseEvents: parseClaudeStreamEvents,
};

export function createClaudeApiAdapter(caps: Caps): AgentAdapter {
  return createHeadlessClaude(caps, claudeApiSpec, apiModel);
}
