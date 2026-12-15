import type { MergeGrant } from "./merge-grant.js";

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "confirm"; reason: string };

export const ALLOW: GuardDecision = { action: "allow" };
export const deny = (reason: string): GuardDecision => ({ action: "deny", reason });

export interface GuardContext {
  /** G-11 で rev (既定は HEAD) の CI verify を確かめる関数 */
  runVerify?: (
    rev?: string,
  ) => Promise<{ ok: boolean; stage: string; tail: string; refusal?: string }>;
  /** DP-02 の場合だけ true。wrangler rollback を verify なしで許可する */
  dp02?: boolean;
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies?: Record<string, "pr" | "direct">;
  /** G-09・G-11: remote が運用対象でないと分かった push・デプロイ先のフォルダ (コマンドに書かれた綴りのまま) */
  nonQuartettoDirs?: ReadonlySet<string>;
  /** G-15: Claude の契約枠の使用量の水準と、その数字 */
  usageLevel?: "ok" | "save" | "stop";
  usageText?: string;
  /** G-15: Claude の契約枠を使う agent の id */
  claudeAgentIds?: readonly string[];
  /** G-08: 人間が「マージしろ」と言いつけた PR (register.ts がマージのときだけ Hub の Console の会話から求める) */
  mergeGrant?: MergeGrant | null;
  /** G-15: 人間が Claude の Worker を言いつけてから、この時刻 (ms) までは G-15 を通す */
  usageGrantedUntil?: number | null;
  /** G-08 の時刻の比べに使ういまの時刻 (ms)。省略時は Date.now() */
  nowMs?: number;
  /** G-20: セッションの作業コピーの root (register.ts が session.start で記録したもの) */
  sessionRoot?: string | null;
}

export interface ToolCallLike {
  tool: string;
  input: Record<string, unknown>;
}

export function inputString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value : "";
}

export function bashCommand(call: ToolCallLike): string {
  return call.tool === "Bash" ? inputString(call.input, "command") : "";
}

/** コマンドの先頭の単語列 (環境変数の代入と sudo を除く) */
export function commandWords(command: string): string[] {
  const words = command.trim().split(/\s+/);
  const result: string[] = [];
  for (const w of words) {
    if (result.length === 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "sudo")) continue;
    result.push(w);
  }
  return result;
}

/** パイプ・&&・;・改行で区切った節 (G-08・G-09・G-11 で途中の節も見るため) */
export function splitCommandSegments(command: string): string[] {
  return command
    .split(/\s*(?:\|\||&&|;|\||\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** cd と git -C が決める作業フォルダ。決められない (変数・cd -・未指定) ときは null */
export const UNKNOWN_DIR = Symbol("unknown-dir");
export type Cwd = string | null | typeof UNKNOWN_DIR;

export function joinDir(base: string | null, dir: string): string {
  if (!base || dir.startsWith("/") || dir.startsWith("~")) return dir;
  return `${base.replace(/\/$/, "")}/${dir}`;
}

const PNPM_VALUE_FLAGS = new Set(["--filter", "-F", "-C", "--dir"]);

/** npx・pnpm・npm (--filter などのフラグと exec・dlx を含む) の前置きを外した、実際に動くコマンドの語 */
export function deploymentArgs(segment: string): string[] {
  const words = commandWords(segment);
  let i = 0;
  if (words[0] === "npx") i = 1;
  else if (words[0] === "pnpm" || words[0] === "npm") {
    i = 1;
    while (i < words.length && words[i]?.startsWith("-")) {
      i += PNPM_VALUE_FLAGS.has(words[i] ?? "") ? 2 : 1;
    }
    if (words[i] === "exec" || words[i] === "dlx") i += 1;
  }
  if (words[i] === "run") i++;
  if (/^(?:.*\/)?quartetto$/.test(words[i] ?? "")) {
    i++;
    if (words[i] === "wrangler" && ["hub", "console"].includes(words[i + 1] ?? ""))
      return ["wrangler", ...words.slice(i + 2)];
    if (words[i] === "deploy" && ["hub", "console"].includes(words[i + 1] ?? ""))
      return [`deploy:${words[i + 1]}`, ...words.slice(i + 2)];
  }
  return words.slice(i);
}
