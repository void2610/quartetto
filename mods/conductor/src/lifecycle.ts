// エージェントや対象に固有の準備・後片付けは LifecycleStep を1件足して載せ、exec-tools は種類を知らない (docs/design/worker-lifecycle.md)
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";

export type CleanupReason = "closed" | "cancelled" | "start_failed";

/** 段に渡す周りの情報。Hub を引く段だけが使う */
export interface StepEnv {
  hubUrl?: string;
}

/** 段のどの口を走らせるか。appliesTo が口ごとに当て先を変えたいときだけ見る */
export type LifecyclePhase = "prepare" | "brief" | "closeCheck" | "cleanup";

/**
 * 準備が断らずに残すもの。external_ref はアダプターの start より前に lease へ浅くマージされ、start の結果と一緒に Hub に残る。
 * note は exec の結果の prepare に、brief は指示書の末尾に入る
 */
export interface PrepareResult {
  external_ref?: Record<string, unknown>;
  note?: string;
  brief?: string;
}

/** 準備の段がしたこと。exec の結果の prepare に入れ、Conductor が読む */
export interface PrepareNote {
  step: string;
  note: string;
}

export interface PrepareOutcome {
  refusal: Refusal | null;
  notes: PrepareNote[];
  /** 指示書の末尾に足す文 (段の登録順) */
  brief: string[];
}

export interface LifecycleStep {
  name: string;
  appliesTo(lease: LeaseWithContext, phase?: LifecyclePhase): boolean;
  /** 断ったときに exec の結果に入れる code。無ければ prepare_refused / close_refused */
  refuseCode?: string;
  /** Worker を始める前の準備。断るときは理由を返す。アダプターへ渡す控えがあれば PrepareResult を返す */
  prepare?(
    caps: Caps,
    lease: LeaseWithContext,
    env: StepEnv,
  ): Promise<string | null | PrepareResult | { refusal: Omit<Refusal, "step"> }>;
  /** 指示書に足す文。始めるときも使い回しで渡すときも走り、断らない (読めなかったことは note に書く) */
  brief?(
    caps: Caps,
    lease: LeaseWithContext,
    env: StepEnv,
  ): Promise<{ brief?: string; note?: string } | null>;
  /** 閉じる前の確かめ。理由を返すと、何も片付けずに close を断る */
  closeCheck?(caps: Caps, lease: LeaseWithContext, env: StepEnv): Promise<string | null>;
  /** 後片付け。したことを1行で返す (何もしなければ null) */
  cleanup?(
    caps: Caps,
    lease: LeaseWithContext,
    reason: CleanupReason,
    env: StepEnv,
  ): Promise<string | null>;
}

export interface Refusal {
  step: string;
  code: string;
  reason: string;
}

export interface CleanupOutcome {
  step: string;
  ok: boolean;
  note: string | null;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 登録順に準備する。1つが断ったら、そこまでに準備した分だけ逆順に片付けて断る */
export async function runPrepare(
  steps: readonly LifecycleStep[],
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv = {},
): Promise<PrepareOutcome> {
  const prepared: LifecycleStep[] = [];
  const notes: PrepareNote[] = [];
  const brief: string[] = [];
  for (const step of steps) {
    if (!step.prepare || !step.appliesTo(lease, "prepare")) continue;
    const answer = await step
      .prepare(caps, lease, env)
      .catch((err: unknown) => `${step.name} の準備に失敗しました: ${message(err)}`);
    if (answer && typeof answer === "object") {
      if ("refusal" in answer) {
        await runCleanup(prepared, caps, lease, "start_failed", env);
        return { refusal: { step: step.name, ...answer.refusal }, notes, brief };
      }
      // 後の段とアダプターの start が同じ lease から控えを読む
      if (answer.external_ref) {
        lease.lease.external_ref = { ...(lease.lease.external_ref ?? {}), ...answer.external_ref };
      }
      if (answer.note) notes.push({ step: step.name, note: answer.note });
      if (answer.brief) brief.push(answer.brief);
      prepared.push(step);
      continue;
    }
    const reason = answer;
    if (reason) {
      await runCleanup(prepared, caps, lease, "start_failed", env);
      return {
        refusal: { step: step.name, code: step.refuseCode ?? "prepare_refused", reason },
        notes,
        brief,
      };
    }
    prepared.push(step);
  }
  return { refusal: null, notes, brief };
}

/** 指示書に足す文を登録順に集める。段が投げても Worker は始め、そのことを note に残す */
export async function runBrief(
  steps: readonly LifecycleStep[],
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv = {},
): Promise<{ notes: PrepareNote[]; brief: string[] }> {
  const notes: PrepareNote[] = [];
  const brief: string[] = [];
  for (const step of steps) {
    if (!step.brief || !step.appliesTo(lease, "brief")) continue;
    const answer: { brief?: string; note?: string } | null = await step
      .brief(caps, lease, env)
      .catch((err: unknown) => ({
        note: `${step.name} の指示書の文を作れませんでした: ${message(err)}`,
      }));
    if (!answer) continue;
    if (answer.note) notes.push({ step: step.name, note: answer.note });
    if (answer.brief) brief.push(answer.brief);
  }
  return { notes, brief };
}

/** 閉じてよいかを確かめる。確かめられなかったときも閉じない (片付けは戻せないため) */
export async function runCloseChecks(
  steps: readonly LifecycleStep[],
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv = {},
): Promise<Refusal | null> {
  for (const step of steps) {
    if (!step.closeCheck || !step.appliesTo(lease, "closeCheck")) continue;
    const reason = await step
      .closeCheck(caps, lease, env)
      .catch((err: unknown) => `${step.name} の確かめに失敗しました: ${message(err)}`);
    if (reason) return { step: step.name, code: step.refuseCode ?? "close_refused", reason };
  }
  return null;
}

/** 登録の逆順に片付ける。1つが失敗しても残りは続け、結果を全部返す */
export async function runCleanup(
  steps: readonly LifecycleStep[],
  caps: Caps,
  lease: LeaseWithContext,
  reason: CleanupReason,
  env: StepEnv = {},
): Promise<CleanupOutcome[]> {
  const out: CleanupOutcome[] = [];
  for (const step of [...steps].reverse()) {
    if (!step.cleanup || !step.appliesTo(lease, "cleanup")) continue;
    try {
      out.push({ step: step.name, ok: true, note: await step.cleanup(caps, lease, reason, env) });
    } catch (err) {
      out.push({ step: step.name, ok: false, note: message(err) });
    }
  }
  return out;
}
