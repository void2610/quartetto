import { closeCancelledTaskLeases } from "./cancelled-leases.js";
import { checkHostsAlive } from "./host-alive.js";
import { sweepStaleHosts } from "./host-sweep.js";
import { state } from "./state.js";
import { usageTicks } from "./usage.js";
import { type WakeContext, waitingPrs } from "./wake-context.js";
import { memoryAlertText, scanMemoryAlerts } from "./workload-budget.js";

export async function sweepHosts(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, now, t, add, info } = ctx;
  // 取り消されたタスクの lease が開いたままなら閉じる (取り消しの入口を問わない)
  for (const c of await closeCancelledTaskLeases(caps, hubUrl, t).catch(() => [])) {
    info(
      "mod",
      c.leaseId,
      c.ok ? "cancelled_lease_closed" : "cancelled_lease_close_failed",
      c.ok
        ? `取り消されたタスク ${c.taskId} の lease ${c.leaseId} を閉じました${c.note ? `（${c.note}）` : ""}`
        : `取り消されたタスク ${c.taskId} の lease ${c.leaseId} を閉じられませんでした: ${c.note}`,
    );
  }

  // 閉じた lease の Worker の常駐が残っていれば片付ける (30分おき)
  const sweep = await sweepStaleHosts(caps, hubUrl, t).catch(() => null);
  for (const s of sweep?.swept ?? []) {
    info(
      "mod",
      s.host,
      "sweep",
      `${s.host} に残っていた Worker の常駐を片付けました：${s.removed.join("、")}`,
    );
  }
  for (const label of sweep?.staleSessions.sessions ?? []) {
    info(
      "mod",
      label,
      "session_swept",
      `lease に結びつかない古いセッションをアーカイブしました：${label}`,
    );
  }
  for (const label of sweep?.staleSessions.museThreads ?? []) {
    info(
      "mod",
      label,
      "muse_thread_swept",
      `閉じた lease の Muse のサブチャットをアーカイブしました：${label}`,
    );
  }
  for (const host of sweep?.ghRepaired ?? []) {
    info(
      "mod",
      host,
      "gh_repaired",
      `${host} の GitHub の認証が切れていたので、ほかの Mac のトークンで入れ直しました`,
    );
  }
  for (const host of sweep?.ghBroken ?? []) {
    add({
      kind: "gh",
      ref: host,
      action: "auth_broken",
      category: "attention",
      text: `${host} の GitHub の認証が切れていて、自動では入れ直せませんでした。認証の生きている Mac がありません（gh auth status）`,
      dedupe: `gh-auth:${host}:${now.toISOString().slice(0, 10)}`,
    });
  }

  // GitHub の API の上限に当たっていれば、認証切れではないと戻る時刻を添えて1件だけお知らせする。
  // 報告の確かめ (verify.ts) が控えた上限も同じお知らせにまとめる
  const rateUntil = Math.max(sweep?.ghRateLimitedUntil ?? 0, state.ghRateLimitUntil ?? 0);
  if (rateUntil > t && rateUntil !== state.ghRateLimitNotifiedUntil) {
    state.ghRateLimitNotifiedUntil = rateUntil;
    add({
      kind: "gh",
      ref: "rate_limit",
      action: "rate_limited",
      category: "info",
      text: `GitHub の API の上限（1時間5000回）に当たっています。認証切れではありません。${new Date(rateUntil).toISOString()} に戻るまで報告の確かめを延ばし、戻ってから確かめ直します`,
      dedupe: `gh-rate-limit:${rateUntil}`,
    });
  }

  // エージェントに10分おきの ssh が3回続けて届かなければ、届かない間は1回だけ起こす。戻ればお知らせする
  const alive = await checkHostsAlive(caps, hubUrl, t).catch(() => null);
  for (const d of alive?.down ?? []) {
    const last = d.lastOkAt ? new Date(d.lastOkAt).toISOString() : "不明";
    add({
      kind: "agent",
      ref: d.host,
      action: "unreachable",
      category: "attention",
      text: `エージェント ${d.host} に30分届きません（最後に届いた時刻：${last}）${waitingPrs()}。電源・ログオン・Windows Update の再起動を疑い、人間に確かめてもらう`,
      dedupe: `host-down:${d.host}:${d.lastOkAt ?? 0}`,
    });
  }
  for (const host of alive?.recovered ?? []) {
    add({
      kind: "agent",
      ref: host,
      action: "reachable",
      category: "info",
      text: `エージェント ${host} に届くようになりました（戻りました）`,
      dedupe: `host-up:${host}:${t}`,
    });
  }
}

export async function monitorMemory(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, t, add, info } = ctx;
  // 重い作業の1つのプロセスがメモリを食い過ぎていれば、プロジェクトと量を添えてお知らせする
  for (const b of await scanMemoryAlerts(caps, hubUrl, t).catch(() => [])) {
    add({
      kind: b.workload.id,
      ref: `${b.host}:${b.pid}`,
      action: "memory",
      category: "info",
      text: memoryAlertText(b),
      dedupe: `${b.workload.id}-mem:${b.host}:${b.pid}`,
      recheck: { check: "process", refs: [`${b.host}:${b.pid}`] },
    });
  }
}

export async function monitorUsage(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, now, add, info } = ctx;
  // 使用量は全 source を一括で測る。上限に達した・明けたは要対応、それ以外の水準の変化はお知らせ
  const usageResult = await usageTicks(caps, hubUrl, now).catch(() => null);
  for (const wake of usageResult?.wakes ?? []) {
    add({
      kind: "usage",
      ref: wake.poolId,
      action: wake.level,
      category: wake.attention ? "attention" : "info",
      text: wake.reason,
      dedupe: wake.key,
      replaceRef: true,
    });
  }
}
