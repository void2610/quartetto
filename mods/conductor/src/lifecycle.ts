// 実行先や対象に固有の準備・後片付けは LifecycleStep を1件足して載せ、exec-tools は種類を知らない (docs/design/worker-lifecycle.md)
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "./caps.js";

export type CleanupReason = "closed" | "cancelled" | "start_failed";

/** 段に渡す周りの情報。Hub を引く段だけが使う */
export interface StepEnv {
  hubUrl?: string;
}

export interface LifecycleStep {
  name: string;
  appliesTo(lease: LeaseWithContext): boolean;
  /** 断ったときに exec の結果に入れる code。無ければ prepare_refused / close_refused */
  refuseCode?: string;
  /** Worker を始める前の準備。断るときは理由を返す */
  prepare?(caps: Caps, lease: LeaseWithContext): Promise<string | null>;
  /** 閉じる前の確かめ。理由を返すと、何も片付けずに close を断る */
  closeCheck?(caps: Caps, lease: LeaseWithContext): Promise<string | null>;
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
): Promise<Refusal | null> {
  const prepared: LifecycleStep[] = [];
  for (const step of steps) {
    if (!step.prepare || !step.appliesTo(lease)) continue;
    const reason = await step
      .prepare(caps, lease)
      .catch((err: unknown) => `${step.name} の準備に失敗しました: ${message(err)}`);
    if (reason) {
      await runCleanup(prepared, caps, lease, "start_failed", env);
      return { step: step.name, code: step.refuseCode ?? "prepare_refused", reason };
    }
    prepared.push(step);
  }
  return null;
}

/** 閉じてよいかを確かめる。確かめられなかったときも閉じない (片付けは戻せないため) */
export async function runCloseChecks(
  steps: readonly LifecycleStep[],
  caps: Caps,
  lease: LeaseWithContext,
): Promise<Refusal | null> {
  for (const step of steps) {
    if (!step.closeCheck || !step.appliesTo(lease)) continue;
    const reason = await step
      .closeCheck(caps, lease)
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
    if (!step.cleanup || !step.appliesTo(lease)) continue;
    try {
      out.push({ step: step.name, ok: true, note: await step.cleanup(caps, lease, reason, env) });
    } catch (err) {
      out.push({ step: step.name, ok: false, note: message(err) });
    }
  }
  return out;
}
