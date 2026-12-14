// 送り出しの前に、控えの項目がまだ成り立つかを種類ごとに確かめ直す (docs/design/conductor-wake.md 2.8 節)
import type { BriefItem } from "./brief.js";
import type { Caps } from "./caps.js";
import { runShellOnHost } from "./host-shell.js";
import { hubGet } from "./hub-client.js";
import { type WakeEvent, type WakeRecheck, state } from "./state.js";
import { waitsOutsideConductor } from "./task-waiting.js";

/** keep: そのまま出す。info: 要対応をお知らせへ落とす。drop: 出さない */
export type RecheckVerdict = "keep" | "info" | "drop";

export interface RecheckContext {
  caps: Caps;
  hubUrl: string;
  /** いまの状態のまとめ。作れない環境では null */
  brief: readonly BriefItem[] | null;
}

/** 同じ種類の項目をまとめて1回で確かめ、項目の key ごとの判定を返す (返さなかった key は keep) */
export type Rechecker = (
  items: readonly { key: string; recheck: WakeRecheck }[],
  ctx: RecheckContext,
) => Promise<ReadonlyMap<string, RecheckVerdict>>;

const checkers = new Map<string, Rechecker>();

export function registerRecheck(check: string, fn: Rechecker): void {
  checkers.set(check, fn);
}

/** 起動し直しの前に控えへ残した古い形 ({ lease, state } / { pr, state }) も読む */
function normalize(raw: unknown): WakeRecheck | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.check === "string" && Array.isArray(r.refs)) return r as unknown as WakeRecheck;
  const st = typeof r.state === "string" ? r.state : undefined;
  if (typeof r.lease === "string") return { check: "worker-state", refs: [r.lease], state: st };
  if (typeof r.pr === "string") return { check: "pr-state", refs: [r.pr], state: st };
  return null;
}

/** 項目の key ごとの判定を返す。確かめが失敗した種類と、確かめの無い項目は判定を持たない (keep) */
export async function recheckVerdicts(
  events: readonly WakeEvent[],
  ctx: RecheckContext,
): Promise<Map<string, RecheckVerdict>> {
  const groups = new Map<string, { key: string; recheck: WakeRecheck }[]>();
  for (const e of events) {
    if (e.category === "human") continue;
    const r = normalize(e.recheck);
    if (!r || !checkers.has(r.check)) continue;
    groups.set(r.check, [...(groups.get(r.check) ?? []), { key: e.key, recheck: r }]);
  }
  const verdicts = new Map<string, RecheckVerdict>();
  await Promise.all(
    [...groups].map(async ([check, items]) => {
      const fn = checkers.get(check);
      if (!fn) return;
      const out = await fn(items, ctx).catch(() => null);
      for (const [key, v] of out ?? []) verdicts.set(key, v);
    }),
  );
  return verdicts;
}

/** drop の項目を除き、info の要対応をお知らせへ落とす */
export function applyRecheck(
  events: readonly WakeEvent[],
  verdicts: ReadonlyMap<string, RecheckVerdict>,
): WakeEvent[] {
  return events.flatMap((e) => {
    const v = verdicts.get(e.key) ?? "keep";
    if (v === "drop") return [];
    if (v === "info" && e.category === "attention") return [{ ...e, category: "info" as const }];
    return [e];
  });
}

/** Hub の一覧の id の集合。読めなければ null (確かめられないので残す) */
async function hubIds(ctx: RecheckContext, path: string, query: Record<string, string>) {
  const out = (await hubGet(ctx.caps.fetch, ctx.hubUrl, path, query)) as {
    items?: { id: string }[];
  } | null;
  return Array.isArray(out?.items) ? new Set(out.items.map((i) => i.id)) : null;
}

function byAny(
  items: readonly { key: string; recheck: WakeRecheck }[],
  alive: (ref: string, r: WakeRecheck) => boolean | null,
): Map<string, RecheckVerdict> {
  const out = new Map<string, RecheckVerdict>();
  for (const { key, recheck } of items) {
    const seen = recheck.refs.map((ref) => alive(ref, recheck));
    if (seen.some((v) => v === null || v === true)) continue;
    out.set(key, "drop");
  }
  return out;
}

// Worker の状態は見回りのキャッシュで見る。別の状態へ移っていればお知らせへ落とし、lease が閉じていれば落とす
registerRecheck("worker-state", async (items, ctx) => {
  const out = new Map<string, RecheckVerdict>();
  const same = items.filter(({ key, recheck }) => {
    const cached = state.execStatusCache[recheck.refs[0] ?? ""];
    const cur = cached?.state;
    if (recheck.reportKey && cached?.reportKey && cached.reportKey !== recheck.reportKey) {
      out.set(key, "info");
      return false;
    }
    // 替わったカードの古い本文を要対応で届けないため、報告と同じくお知らせへ落とす
    if (
      recheck.approvalKey !== undefined &&
      cached?.approvalRequest !== undefined &&
      cached.approvalRequest !== recheck.approvalKey
    ) {
      out.set(key, "info");
      return false;
    }
    if (!cur || !recheck.state || cur === recheck.state) return true;
    out.set(key, "info");
    return false;
  });
  if (same.length > 0) {
    for (const [key, v] of await leaseOpenVerdicts(same, ctx)) out.set(key, v);
  }
  return out;
});

// PR はいまの状態のまとめの「対応の要る PR」で見る。まとめが作れなければ確かめない
registerRecheck("pr-state", async (items, ctx) => {
  const out = new Map<string, RecheckVerdict>();
  if (!ctx.brief) return out;
  const needing = new Set(
    (ctx.brief.find((i) => i.label === "対応の要る PR")?.value ?? "")
      .split("、")
      .filter((v) => v && v !== "なし"),
  );
  for (const { key, recheck } of items) {
    if (!needing.has(`${recheck.refs[0]} ${recheck.state}`)) out.set(key, "info");
  }
  return out;
});

// タスクがいまもその状態で、人間を待っても止められてもいないか。状態ごとに1回だけ一覧を引く (tasks_status の索引が効く)
registerRecheck("task-status", async (items, ctx) => {
  const states = [...new Set(items.map((i) => i.recheck.state ?? ""))].filter(Boolean);
  const sets = new Map(
    await Promise.all(
      states.map(async (st) => {
        const out = (await hubGet(ctx.caps.fetch, ctx.hubUrl, "/v1/tasks", { status: st }).catch(
          () => null,
        )) as { items?: { id: string; data?: { waiting_on?: string | null } | null }[] } | null;
        const ids = Array.isArray(out?.items)
          ? new Set(out.items.filter((t) => !waitsOutsideConductor(t)).map((t) => t.id))
          : null;
        return [st, ids] as const;
      }),
    ),
  );
  return byAny(items, (ref, r) => {
    const set = sets.get(r.state ?? "");
    return set ? set.has(ref) : null;
  });
});

/** lease がまだ開いているか。開いた lease の一覧を1回だけ引く (leases_active の索引が効く) */
async function leaseOpenVerdicts(
  items: readonly { key: string; recheck: WakeRecheck }[],
  ctx: RecheckContext,
): Promise<Map<string, RecheckVerdict>> {
  const open = await hubIds(ctx, "/v1/leases", { status: "active" }).catch(() => null);
  return byAny(items, (ref) => (open ? open.has(ref) : null));
}

registerRecheck("lease-open", leaseOpenVerdicts);

// 止まりの起こしは、控えに入れた後に Worker が動いていれば (動きの起点が変われば) もう成り立たない
registerRecheck("lease-still", async (items, ctx) => {
  const out = new Map<string, RecheckVerdict>();
  const unmoved = items.filter(({ key, recheck }) => {
    const since = state.leaseMotion[recheck.refs[0] ?? ""]?.since;
    if (!since || !recheck.state || since === recheck.state) return true;
    out.set(key, "drop");
    return false;
  });
  if (unmoved.length > 0) {
    for (const [key, v] of await leaseOpenVerdicts(unmoved, ctx)) out.set(key, v);
  }
  return out;
});

// agenda がまだ開いているか。開いた agenda の一覧を1回だけ引く
registerRecheck("agenda-open", async (items, ctx) => {
  const out = (await hubGet(ctx.caps.fetch, ctx.hubUrl, "/v1/agenda", { status: "open" })) as {
    items?: { id: string; due_at?: string | null }[];
  };
  if (!Array.isArray(out?.items)) return new Map();
  const open = new Map(out.items.map((row) => [row.id, row.due_at]));
  // キューに入った後に延期・解除されたリマインドを送らない
  return byAny(items, (ref, r) => open.has(ref) && (!r.state || r.state === open.get(ref)));
});

// プロセス (host:pid) がまだあるか。Mac ごとに1回の ps で見る
registerRecheck("process", async (items, ctx) => {
  const pidsByHost = new Map<string, Set<string>>();
  for (const { recheck } of items) {
    for (const ref of recheck.refs) {
      const at = ref.lastIndexOf(":");
      const host = ref.slice(0, at);
      const pid = ref.slice(at + 1);
      if (!host || !/^\d+$/.test(pid)) continue;
      pidsByHost.set(host, (pidsByHost.get(host) ?? new Set()).add(pid));
    }
  }
  const alive = new Map<string, Set<string> | null>();
  await Promise.all(
    [...pidsByHost].map(async ([host, pids]) => {
      const out = await runShellOnHost(ctx.caps, host, `ps -o pid= -p ${[...pids].join(",")}`, {
        timeoutMs: 30_000,
      }).catch(() => null);
      // ps は見つからない pid があると 1 で終わる。それ以外の失敗は確かめられないので残す
      const code = out?.result.exitCode;
      alive.set(
        host,
        out && (code === 0 || code === 1)
          ? new Set(out.result.stdout.split(/\s+/).filter(Boolean))
          : null,
      );
    }),
  );
  return byAny(items, (ref) => {
    const at = ref.lastIndexOf(":");
    const set = alive.get(ref.slice(0, at));
    return set ? set.has(ref.slice(at + 1)) : null;
  });
});
