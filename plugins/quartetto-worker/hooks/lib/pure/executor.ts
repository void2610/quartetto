// ExecutorAdapter インターフェースと共通状態 (9.0)。外部依存なし (MR-02)。
import { isAgentConfigKey } from "./agents-hosts.js";
import type { AutoPermissionApproval } from "./permission-approval.js";
import type { QtReport } from "./report.js";
import {
  WORKER_PROFILES,
  type WorkerKind,
  resolveAdapterKind,
  workerProfile,
} from "./worker-profile.js";

/** Worker が途中で公開した Artifact。ref は https://claude.ai/artifact/<id> の URL */
export interface PublishedArtifact {
  ref: string;
  title?: string;
}

/** EX-04: status が返す共通状態 */
export type ExecStatus =
  | {
      state: "working";
      note?: string;
      last_activity_at?: string;
      published_artifacts?: PublishedArtifact[];
      /** Muse の停止ボタンが見えるか。読めなければ null (急かしの判断と記録に使う) */
      stop_visible?: boolean | null;
      /** Muse の panel が作業中表示か。読めなければ null */
      busy?: boolean | null;
      panel_status?: string | null;
      /** 活動項目の候補はあるが、この lease のものと確定できないときだけ unknown */
      panel_state?: "unknown";
      last_message_head?: string | null;
      /** スレッドと照合できた未完了の活動項目の数。読めなければ null (急かしの判断と記録に使う) */
      thread_open_items?: number | null;
      /** 照合できた項目の最後の経過。無ければ null */
      panel_active_last?: string | null;
    }
  | {
      state: "needs_input";
      questions: string[];
      approval_waiting?: boolean;
      /** 承認カードの求めの文そのもの (自動で押してよい表と照らすのに使う) */
      permission_request?: string;
      /** 承認の求めが出ているサイドチャットの見出し (開いている会話に無いときだけ) */
      permission_chat_title?: string;
    }
  | { state: "usage_limited"; resets_at?: string }
  | { state: "finished"; report: QtReport; published_artifacts?: PublishedArtifact[] }
  | { state: "failed"; reason: string };

export type ExecState = ExecStatus["state"];

export const EXEC_STATES: readonly ExecState[] = [
  "working",
  "needs_input",
  "usage_limited",
  "finished",
  "failed",
];

/** ブランチの運用 (R-35, PJ-04)。projects.config.branch_policy に入る */
export interface BranchPolicy {
  mode: "pr" | "direct";
  /** 既定のブランチ */
  base: string;
  /** direct で枝を名指ししないときの Worker の push 先。省略時は "base" */
  worker_push?: "base" | "task";
}

/** project.config から branch_policy を取り出す。形が合わなければ null (PJ-04) */
export function branchPolicyOf(config: unknown): BranchPolicy | null {
  if (typeof config !== "object" || config === null) return null;
  const bp = (config as Record<string, unknown>).branch_policy;
  if (typeof bp !== "object" || bp === null) return null;
  const { mode, base, worker_push } = bp as Record<string, unknown>;
  if (mode !== "pr" && mode !== "direct") return null;
  if (typeof base !== "string" || !base) return null;
  if (worker_push === undefined) return { mode, base };
  if (worker_push !== "base" && worker_push !== "task") return null;
  return { mode, base, worker_push };
}

/**
 * project.config の branch_policy を必ず取り出す。無い・形が違うときは補わずに投げる (PJ-04)。
 * 読む側 (アダプター・mod) はこれを使い、PR か直接かを推し量らない
 */
export function requireBranchPolicy(config: unknown, projectId: string): BranchPolicy {
  const policy = branchPolicyOf(config);
  if (!policy) {
    throw new Error(
      `プロジェクト ${projectId} の config.branch_policy が無いか形が違う。qt_project_put で {mode: "pr" | "direct", base} を登録する (PJ-04)`,
    );
  }
  return policy;
}

/**
 * executors.config の鍵で、実行先の動きを変えるもの (kind ごと)。登録で必須にし、
 * アダプターは値が無いときに補わず誤りにする。"string" は空でない文字列、
 * "string|null" は null で「無し」を明示する、配列は取りうる値
 */
export type ExecutorConfigKey = "string" | "string|null" | "boolean" | readonly string[];
/** どの kind にも要る鍵 */
const COMMON_EXECUTOR_CONFIG_KEYS: Record<string, ExecutorConfigKey> = {
  /** true なら同じプロジェクトの lease を同時に1つまでにする (Hub の lease の取得が見る) */
  one_lease_per_project: "boolean",
};
const KIND_EXECUTOR_CONFIG_KEYS: Record<
  WorkerKind | "conductor",
  Record<string, ExecutorConfigKey>
> = {
  "claude-local": {
    ssh_host: "string",
    platform: ["darwin", "linux"],
    /** 作業フォルダの親 (例: ~/Documents/GitHub)。projects.config.local があればそちらが先 */
    repo_root: "string",
  },
  "claude-cloud": { environment_id: "string" },
  /** api_key_file は claude-sdk-chat の設定か鍵そのもののファイル。base_url・auth_env は省略できる追加の鍵 */
  "claude-api": {
    ssh_host: "string",
    platform: ["darwin"],
    repo_root: "string",
    cli_path: "string",
    api_key_file: "string",
    model: "string|null",
  },
  muse: {
    ssh_host: "string",
    /** Mac 側の作業フォルダの親 (Unity の片付けなどで使う) */
    repo_root: "string",
    /** 人間が許した Mac の利用の範囲。許していなければ null */
    mac_access: "string|null",
  },
  codex: { ssh_host: "string", repo_root: "string", cli_path: "string", model: "string|null" },
  antigravity: {
    ssh_host: "string",
    repo_root: "string",
    cli_path: "string",
    model: "string|null",
  },
  /** relay_host は Conductor が動く台の中継名。止まったとき Hub がその中継エージェントに起こし直させる */
  conductor: { relay_host: "string" },
};

export const EXECUTOR_CONFIG_KEYS: Record<
  string,
  Record<string, ExecutorConfigKey>
> = Object.fromEntries(
  Object.entries(KIND_EXECUTOR_CONFIG_KEYS).map(([kind, keys]) => [
    kind,
    { ...COMMON_EXECUTOR_CONFIG_KEYS, ...keys },
  ]),
);

/** エージェントの行の config の欠け・誤り。つながりはエージェントと台の行が持つので共通の鍵だけを見る */
export function agentExecutorConfigProblems(config: Record<string, unknown>): string[] {
  return configProblemsFor(COMMON_EXECUTOR_CONFIG_KEYS, config);
}

/** executor の config の欠け・誤りを「鍵の名前」で返す。知らない kind は kind を返す */
export function executorConfigProblems(kind: string, config: Record<string, unknown>): string[] {
  const keys = EXECUTOR_CONFIG_KEYS[kind];
  if (!keys) return ["kind"];
  return configProblemsFor(keys, config);
}

function configProblemsFor(
  keys: Record<string, ExecutorConfigKey>,
  config: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  for (const [key, spec] of Object.entries(keys)) {
    const value = config[key];
    const ok =
      spec === "string"
        ? typeof value === "string" && value.length > 0
        : spec === "string|null"
          ? value === null || (typeof value === "string" && value.length > 0)
          : spec === "boolean"
            ? typeof value === "boolean"
            : typeof value === "string" && spec.includes(value);
    if (!ok) problems.push(`config.${key}`);
  }
  return problems;
}

/** アダプターが executor の config の文字列を読む。無ければ補わずに投げる */
export function executorConfigString(
  executor: { id: string; config: Record<string, unknown> },
  key: string,
): string {
  const value = executor.config[key];
  if (typeof value !== "string" || !value) {
    throw new Error(
      `executor ${executor.id} の config.${key} がありません。qt_agent_put / qt_host_put / qt_provider_put で登録する`,
    );
  }
  return value;
}

/** null で「無し」を明示する鍵を読む。鍵そのものが無いときは補わずに投げる */
export function executorConfigNullable(
  executor: { id: string; config: Record<string, unknown> },
  key: string,
): string | null {
  const value = executor.config[key];
  if (value === null) return null;
  return executorConfigString(executor, key);
}

/** lease + executor + project + task (あれば) をまとめた、アダプターへ渡す文脈 */
export interface LeaseWithContext {
  lease: {
    id: string;
    agent_id?: string | null;
    provider_id?: string | null;
    host_id?: string | null;
    task_id: string | null;
    external_ref: Record<string, unknown> | null;
    [key: string]: unknown;
  };
  executor: {
    id: string;
    kind: string;
    capabilities: string[];
    config: Record<string, unknown>;
    [key: string]: unknown;
  };
  project: {
    id: string;
    repo: string | null;
    config: Record<string, unknown>;
    [key: string]: unknown;
  };
  task?: {
    id: string;
    title: string;
    brief?: string | null;
    requires?: string[];
    [key: string]: unknown;
  };
  /** lease のエージェント (lease.agent_id がある時だけ。docs/design/agents-hosts.md) */
  agent?: ConfigRow & { kind: string };
  /** lease の台 (lease.host_id がある時だけ) */
  host?: ConfigRow & {
    access_policy: string | null;
    start?: string;
  };
  /** Muse を操作するブラウザが動く台 (Muse のエージェントの config.control_host) */
  controlHost?: ConfigRow;
  /** lease の API 提供先 (lease.provider_id がある時だけ)。鍵・接続先・モデルはこの行が持つ */
  provider?: {
    id: string;
    base_url: string | null;
    auth_env: string;
    api_key_file: string;
    model: string | null;
    [key: string]: unknown;
  };
}

interface ConfigRow {
  id: string;
  config?: Record<string, unknown>;
  [key: string]: unknown;
}

// エージェントの行が持つ鍵。ほかの鍵 (ssh_host・platform・repo_root・environment_id など) は台の行が持つ
// API 提供先の行が持つ鍵 (claude-api)。model は提供先があるときだけ提供先のもの
const PROVIDER_KEYS = new Set(["api_key_file", "base_url", "auth_env"]);

/** アダプターを選ぶ種類。エージェントの種類で選び、Claude は台の起こし方で手元か入れ物かを分ける */
export function adapterKindOf(ctx: LeaseWithContext): string {
  return resolveAdapterKind(ctx.executor.kind, ctx.agent?.kind, ctx.host?.start);
}

export function profileOf(ctx: LeaseWithContext) {
  return workerProfile(adapterKindOf(ctx));
}

/** Worker の設定の鍵を持つ行。Muse のつながりは操作するブラウザの台、エージェントの無い古い lease は実行先の行 */
function configOwnerOf(
  ctx: LeaseWithContext,
  key: string,
): { label: string; config: Record<string, unknown> } {
  const { agent } = ctx;
  if (!agent) return { label: `executor ${ctx.executor.id}`, config: ctx.executor.config };
  if (PROVIDER_KEYS.has(key) || (key === "model" && ctx.provider)) {
    if (!ctx.provider) return { label: `agent ${agent.id} の提供先`, config: {} };
    return { label: `provider ${ctx.provider.id}`, config: ctx.provider };
  }
  if (isAgentConfigKey(agent.kind, key))
    return { label: `agent ${agent.id}`, config: agent.config ?? {} };
  const host = profileOf(ctx)?.session === "muse" ? ctx.controlHost : ctx.host;
  if (!host) return { label: `agent ${agent.id} の台`, config: {} };
  return { label: `host ${host.id}`, config: host.config ?? {} };
}

/** Worker が動く台のつながりの設定 (platform などを読む) */
export function workerHostConfigOf(ctx: LeaseWithContext): Record<string, unknown> {
  return configOwnerOf(ctx, "platform").config;
}

/** null で「無し」を明示する Worker の設定の鍵を読む。鍵そのものが無いときは補わずに投げる */
export function workerConfigNullable(ctx: LeaseWithContext, key: string): string | null {
  if (configOwnerOf(ctx, key).config[key] === null) return null;
  return workerConfigString(ctx, key);
}

/** 省略できる Worker の設定の鍵を読む。無い・空・文字列でなければ null */
export function workerConfigOptional(ctx: LeaseWithContext, key: string): string | null {
  const value = configOwnerOf(ctx, key).config[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** アダプターが Worker の設定の文字列を読む。無ければ補わずに投げる */
export function workerConfigString(ctx: LeaseWithContext, key: string): string {
  const owner = configOwnerOf(ctx, key);
  const value = owner.config[key];
  if (typeof value !== "string" || !value) {
    throw new Error(`${owner.label} の config.${key} がありません`);
  }
  return value;
}

/** Worker の作業の種類。種類ごとに Worker のモデルを選ぶ (agd_eac3a0beb9444473) */
export type WorkKind = "code" | "research" | "docs";

export const WORK_KINDS: readonly WorkKind[] = ["code", "research", "docs"];

// コードはテストで成果を決定論的に確かめられるので Sonnet、調べ物・文書・判断の材料は Opus
const MODEL_BY_KIND: Record<WorkKind, string> = {
  code: "sonnet",
  research: "opus",
  docs: "opus",
};

/** 明示の model を優先し、無ければ作業の種類 (既定は code) からモデルの別名を決める */
export function workerModelFor(workKind?: string | null, model?: string | null): string {
  if (typeof model === "string" && model.trim()) return model.trim();
  const kind = WORK_KINDS.includes(workKind as WorkKind) ? (workKind as WorkKind) : "code";
  return MODEL_BY_KIND[kind];
}

/** start に渡す起動の選択 */
export interface StartOptions {
  /** Claude Code が受け付けるモデルの別名 (sonnet / opus) か ID */
  model?: string;
}

/** EX-03: すべての実行先が実装する操作 */
export interface ExecutorAdapter {
  kind: WorkerKind;
  /** 再開時にモデルを選び直せる実行先だけが指定する。既存セッションは起動時の記録を保つ */
  modelForAssignment?(lease: LeaseWithContext, requested: string): string;
  start(
    lease: LeaseWithContext,
    brief: string,
    options?: StartOptions,
  ): Promise<{ external_ref: Record<string, unknown> }>;
  /**
   * 終わった Worker を閉じずに、同じセッションへ次のタスクの指示書を渡す (worker-reuse)。
   * lease は新しいタスクの lease の文脈で、external_ref には旧 lease から引き継いだ
   * セッションの手がかり (session_id など) が入っている。新しいセッションは作らない。
   * 実装しないアダプターでは、呼び出し側が send で代替する。
   */
  assign?(
    lease: LeaseWithContext,
    brief: string,
    options?: StartOptions,
  ): Promise<{ external_ref: Record<string, unknown> }>;
  status(lease: LeaseWithContext): Promise<ExecStatus>;
  send(lease: LeaseWithContext, text: string): Promise<void>;
  /** 承認カードのボタンを押すなど、画面側の承認操作ができるアダプターだけが持つ */
  approve?(lease: LeaseWithContext): Promise<void>;
  /**
   * 自動で押してよい表 (permission-approval.ts) に合う承認だけを、表のボタンで押す。
   * 押す直前に実際のカードの文を表と照らし直し、合わなければ押さずに例外にする。
   * 押したサイドチャットの見出しが分かれば返す (開いている会話なら null)
   */
  approveAuto?(
    lease: LeaseWithContext,
    approval: AutoPermissionApproval,
  ): Promise<{ chat_title: string | null }>;
  /** 許可のカードで断る操作ができるアダプターだけが持つ */
  deny?(lease: LeaseWithContext): Promise<void>;
  /**
   * lease を閉じずに、Worker の今の動きだけを止める (Console の「止める」)。止めた後も同じセッションへ
   * send で続きを送れること。止め方の無い実行先は実装しない (INTERRUPTIBLE_EXECUTOR_KINDS に載せない)
   */
  interrupt?(lease: LeaseWithContext): Promise<void>;
  cancel(lease: LeaseWithContext): Promise<void>;
  close(lease: LeaseWithContext): Promise<void>;
}

/**
 * interrupt を持つ実行先の kind。Console は lease の実行先がここに無ければ「止める」を出さない。
 * codex・antigravity は実行中のプロセスを殺すしか無く、終了コードで failed になるので載せない
 */
export const INTERRUPTIBLE_EXECUTOR_KINDS: readonly string[] = Object.entries(WORKER_PROFILES)
  .filter(([, profile]) => profile.interrupt)
  .map(([kind]) => kind);

/** 作業ブランチ名の既定 (QT-BRANCH が無い古い指示書向けの fallback)。
 *  FIX-22 / R-33: 命名規則は廃止され、ブランチは Conductor が QT-BRANCH で決める */
export function qtBranchName(taskId: string, slug: string): string {
  return `qt/${taskId}-${slug}`;
}
