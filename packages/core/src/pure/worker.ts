// AgentAdapter インターフェースと共通状態 (9.0)。外部依存なし (MR-02)。
import { LEGACY_CONFIG } from "./agent-catalog.js";
import { isAgentConfigKey } from "./agents-hosts.js";
import type { AutoPermissionApproval } from "./permission-approval.js";
import type { QtReport } from "./report.js";
import type { DeliveryResult } from "./worker-instruction.js";
import {
  WORKER_PROFILES,
  type WorkerKind,
  isRunnerKind,
  resolveAdapterKind,
  runnerAdapterKind,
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
      /** The adapter positively verified an idle worker panel without an active command. */
      progress_observation?: "confirmed_idle";
      observation_blocker?:
        | "muse_profile_lock"
        | "muse_observation_unconfirmed"
        | "muse_launch_receipt_missing";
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
      /** Muse が、最後に送った文へまだ何も書いていない */
      reply_pending?: true;
      /** 照合できた項目の最後の経過。無ければ null */
      panel_active_last?: string | null;
    }
  | {
      state: "needs_input";
      questions: string[];
      /** 応答は終わっていて、報告が規則に合わない・無いために確認が要る。止めるボタンはもう無い */
      turn_ended?: true;
      approval_waiting?: boolean;
      approval_evidence?: "text_only";
      permission_digest?: string;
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
 * agents.config の鍵で、エージェントの動きを変えるもの (kind ごと)。登録で必須にし、
 * アダプターは値が無いときに補わず誤りにする。"string" は空でない文字列、
 * "string|null" は null で「無し」を明示する、配列は取りうる値
 */
export type WorkerConfigKey = "string" | "string|null" | "boolean" | readonly string[];
/** どの kind にも要る鍵 */
const COMMON_WORKER_CONFIG_KEYS: Record<string, WorkerConfigKey> = {
  /** true なら同じプロジェクトの lease を同時に1つまでにする (Hub の lease の取得が見る) */
  one_lease_per_project: "boolean",
};
export const WORKER_CONFIG_KEYS: Record<
  string,
  Record<string, WorkerConfigKey>
> = Object.fromEntries(
  Object.entries(LEGACY_CONFIG).map(([kind, keys]) => [
    kind,
    { ...COMMON_WORKER_CONFIG_KEYS, ...keys },
  ]),
);

/** エージェントの行の config の欠け・誤り。つながりはエージェントと台の行が持つので共通の鍵だけを見る */
export function agentWorkerConfigProblems(config: Record<string, unknown>): string[] {
  return configProblemsFor(COMMON_WORKER_CONFIG_KEYS, config);
}

/** agent の config の欠け・誤りを「鍵の名前」で返す。知らない kind は kind を返す */
export function workerConfigProblems(kind: string, config: Record<string, unknown>): string[] {
  const keys = WORKER_CONFIG_KEYS[kind];
  if (!keys) return ["kind"];
  return configProblemsFor(keys, config);
}

function configProblemsFor(
  keys: Record<string, WorkerConfigKey>,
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

/** アダプターが agent の config の文字列を読む。無ければ補わずに投げる */
export function workerConfigString(
  worker: { id: string; config: Record<string, unknown> },
  key: string,
): string {
  const value = worker.config[key];
  if (typeof value !== "string" || !value) {
    throw new Error(
      `agent ${worker.id} の config.${key} がありません。qt_agent_put / qt_host_put / qt_provider_put で登録する`,
    );
  }
  return value;
}

/** null で「無し」を明示する鍵を読む。鍵そのものが無いときは補わずに投げる */
export function workerConfigNullable(
  worker: { id: string; config: Record<string, unknown> },
  key: string,
): string | null {
  const value = worker.config[key];
  if (value === null) return null;
  return workerConfigString(worker, key);
}

/** lease + agent + project + task (あれば) をまとめた、アダプターへ渡す文脈 */
export interface LeaseWithContext {
  runnerPermissionDigest?: string;
  lease: {
    id: string;
    agent_id?: string | null;
    provider_id?: string | null;
    host_id?: string | null;
    task_id: string | null;
    external_ref: Record<string, unknown> | null;
    [key: string]: unknown;
  };
  worker: {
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
  if (ctx.lease.external_ref?.runner_request_id && ctx.agent && isRunnerKind(ctx.agent.kind))
    return runnerAdapterKind(ctx.agent.kind);
  return resolveAdapterKind(ctx.worker.kind, ctx.agent?.kind, ctx.host?.start);
}

export function profileOf(ctx: LeaseWithContext) {
  return workerProfile(adapterKindOf(ctx));
}

/**
 * Worker の設定の鍵を持つ行。Muse のつながり (ssh_host・repo_root) は操作するブラウザの台
 * (control_host のホスト) の行、台の決まらない Muse の mac_access はエージェントの行が持つ
 * (台が決まれば、その台の access_policy を読む)。エージェントの無い古い lease はエージェントの行。
 * tool は、その行を登録し直す道具の名前 (断るときの文言に使う)
 */
function configOwnerOf(
  ctx: LeaseWithContext,
  key: string,
): { label: string; config: Record<string, unknown>; tool: string } {
  const { agent } = ctx;
  if (!agent)
    return { label: `agent ${ctx.worker.id}`, config: ctx.worker.config, tool: "qt_agent_put" };
  if (PROVIDER_KEYS.has(key) || (key === "model" && ctx.provider)) {
    if (!ctx.provider)
      return { label: `agent ${agent.id} の提供先`, config: {}, tool: "qt_provider_put" };
    return { label: `provider ${ctx.provider.id}`, config: ctx.provider, tool: "qt_provider_put" };
  }
  if (isAgentConfigKey(agent.kind, key) || key === "mac_access")
    return { label: `agent ${agent.id}`, config: agent.config ?? {}, tool: "qt_agent_put" };
  const host = profileOf(ctx)?.session === "browser" ? ctx.controlHost : ctx.host;
  if (!host) return { label: `agent ${agent.id} のホスト`, config: {}, tool: "qt_host_put" };
  return { label: `host ${host.id}`, config: host.config ?? {}, tool: "qt_host_put" };
}

/** Worker が動く台のつながりの設定 (platform などを読む) */
export function workerHostConfigOf(ctx: LeaseWithContext): Record<string, unknown> {
  return configOwnerOf(ctx, "platform").config;
}

/** null で「無し」を明示する Worker の設定の鍵を読む。鍵そのものが無いときは補わずに投げる */
export function leaseConfigNullable(ctx: LeaseWithContext, key: string): string | null {
  if (configOwnerOf(ctx, key).config[key] === null) return null;
  return leaseConfigString(ctx, key);
}

/** 省略できる Worker の設定の鍵を読む。無い・空・文字列でなければ null */
export function leaseConfigOptional(ctx: LeaseWithContext, key: string): string | null {
  const value = configOwnerOf(ctx, key).config[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** アダプターが Worker の設定の文字列を読む。無ければ補わずに投げる */
export function leaseConfigString(ctx: LeaseWithContext, key: string): string {
  const owner = configOwnerOf(ctx, key);
  const value = owner.config[key];
  if (typeof value !== "string" || !value) {
    throw new Error(`${owner.label} の config.${key} がありません。${owner.tool} で登録する`);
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
  hubUrl?: string;
  /** Runner が所有者と終了を確認した前回の実行先。 */
  previousRun?: Record<string, unknown>;
  beforeLaunch?: (ref: Record<string, unknown>) => Promise<void>;
  /** Claude Code が受け付けるモデルの別名 (sonnet / opus) か ID */
  model?: string;
}

/** EX-03: すべてのエージェントが実装する操作 */
export interface AgentAdapter {
  kind: WorkerKind;
  /** 再開時にモデルを選び直せるエージェントだけが指定する。既存セッションは起動時の記録を保つ */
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
  delivery?: {
    send(
      lease: LeaseWithContext,
      text: string,
      deliveryId: string,
    ): Promise<"delivered" | "delivered_after_turn" | "sending">;
    receipt(lease: LeaseWithContext, deliveryId: string): Promise<DeliveryResult | "sending">;
  };
  // 押したカードの種類とボタンを返すのは、Hub の記録に写すため
  approve?(
    lease: LeaseWithContext,
  ): Promise<{ chat_title?: string | null; card_kind?: string; button?: string }>;
  // 表に合わない求めを押さないよう、押す直前に実際のカードと照らし直す
  approveAuto?(
    lease: LeaseWithContext,
    approval: AutoPermissionApproval,
  ): Promise<{ chat_title: string | null; card_kind?: string; button?: string }>;
  /** 許可のカードで断る操作ができるアダプターだけが持つ */
  deny?(lease: LeaseWithContext): Promise<void>;
  /**
   * lease を閉じずに、Worker の今の動きだけを止める (Console の「止める」)。止めた後も同じセッションへ
   * send で続きを送れること。止め方の無いエージェントは実装しない (INTERRUPTIBLE_AGENT_KINDS に載せない)
   * not_clicked は副作用なしが確認済み。unconfirmed は操作された可能性があり、自動再送しない。
   */
  interrupt?(
    lease: LeaseWithContext,
  ): Promise<void> | Promise<"not_clicked" | "unconfirmed" | undefined>;
  cancel(
    lease: LeaseWithContext,
    options?: { shortProfileLock?: boolean },
  ): Promise<void> | Promise<"clicked" | "not_clicked" | "unconfirmed" | undefined>;
  close(lease: LeaseWithContext): Promise<void>;
}

/**
 * interrupt を持つエージェントの kind。Console は lease のエージェントがここに無ければ「止める」を出さない。
 * codex・antigravity は実行中のプロセスを殺すしか無く、終了コードで failed になるので載せない
 */
export const INTERRUPTIBLE_AGENT_KINDS: readonly string[] = Object.entries(WORKER_PROFILES)
  .filter(([, profile]) => profile.interrupt)
  .map(([kind]) => kind);

/** 作業ブランチ名の既定 (QT-BRANCH が無い古い指示書向けの fallback)。
 *  FIX-22 / R-33: 命名規則は廃止され、ブランチは QT-BRANCH で指定する */
export function qtBranchName(taskId: string, slug: string): string {
  return `qt/${taskId}-${slug}`;
}
