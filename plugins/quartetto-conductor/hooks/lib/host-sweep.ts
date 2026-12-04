// 閉じた lease の Worker の常駐 (io.quartetto.qt-host-<lease>) が Mac に残っていれば片付ける。
// 取り消しや起動の失敗の途中で落ちると残り、閉じた後も remote-control が動き続けるため
import type { Caps } from "./caps.js";
import { ghStatusShell, parseGhShellState } from "./executors/gh-rate-limit.js";
import {
  type HostPlatform,
  hostPlatformOf,
  residentListShell,
  residentStopShell,
} from "./executors/host-platform.js";
import { NO_SELF_HOST, isSelfHost, runShellOnHost, shellQuote } from "./host-shell.js";
import { hubGet } from "./hub-client.js";
import { type SessionSweepResult, sweepStaleSessions } from "./session-archive.js";
import { state } from "./state.js";

export const HOST_SWEEP_EVERY_MS = 30 * 60_000;
const LABEL_PREFIX = "io.quartetto.qt-host-";

/** 常駐の plist の名前の一覧から、動いている lease に無いものの lease id を返す */
export function staleLeaseIds(listing: string, activeIds: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const line of listing.split("\n")) {
    const m = line.trim().match(/io\.quartetto\.qt-host-(lse_[0-9a-f]{16})\.(?:plist|service)$/);
    if (m?.[1] && !activeIds.has(m[1])) ids.add(m[1]);
  }
  return [...ids];
}

// launchd から動く mod や ssh の非対話のシェルでは gh が PATH に無いことがある
const GH_PATH =
  'PATH="$PATH:/etc/profiles/per-user/$(id -un)/bin:/run/current-system/sw/bin:/opt/homebrew/bin"';
const GH_STATUS = ghStatusShell(GH_PATH);

export interface GhAuthState {
  host: string;
  local: boolean;
  ok: boolean;
  /** API の上限に当たっていて認証は切れていない。戻る時刻 (ms)。認証切れとして扱わない */
  rateLimitedUntil?: number;
}

/** 認証の生きている Mac を1台選び、切れている Mac へそのトークンを入れ直す組を返す。自ホストを優先する */
export function planGhRepair(
  states: readonly GhAuthState[],
): { src: GhAuthState; dst: GhAuthState[] } | null {
  const broken = states.filter((s) => !s.ok && s.rateLimitedUntil === undefined);
  if (broken.length === 0) return null;
  const src = states.find((s) => s.ok && s.local) ?? states.find((s) => s.ok);
  return src ? { src, dst: broken } : null;
}

/** src のトークンを dst の gh に入れるシェル。トークンはパイプの中だけを通り、出力に出ない */
export function ghRepairCommand(src: GhAuthState, dst: GhAuthState): string {
  const token = `${GH_PATH}; gh auth token -h github.com`;
  // ssh のログインのシェルはキーチェーンを開けないことがあるため、hosts.yml に書く
  const login = `${GH_PATH}; gh auth login -h github.com --with-token --insecure-storage`;
  const side = (s: GhAuthState, cmd: string) =>
    s.local ? `(${cmd})` : `ssh -o BatchMode=yes ${shellQuote(s.host)} ${shellQuote(cmd)}`;
  return `${side(src, token)} | ${side(dst, login)}`;
}

/** 各 Mac の GitHub の認証を確かめ、切れていれば生きている Mac のトークンで入れ直す */
async function checkGhAuth(
  caps: Caps,
  hosts: readonly string[],
): Promise<{ repaired: string[]; broken: string[]; rateLimitedUntil: number | null }> {
  const self = caps.selfHost ? await caps.selfHost().catch(() => NO_SELF_HOST) : NO_SELF_HOST;
  const read = async (host: string): Promise<GhAuthState | null> => {
    const out = await runShellOnHost(caps, host, GH_STATUS).catch(() => null);
    if (!out || out.result.exitCode !== 0) return null;
    const parsed = parseGhShellState(out.result.stdout);
    if (!parsed) return null;
    const base = { host, local: isSelfHost(host, self) };
    if (parsed.kind === "limit") return { ...base, ok: false, rateLimitedUntil: parsed.resetAt };
    return { ...base, ok: parsed.kind === "ok" };
  };
  const states = (await Promise.all(hosts.map(read))).filter((s): s is GhAuthState => s !== null);
  const limits = states.flatMap((s) =>
    s.rateLimitedUntil === undefined ? [] : [s.rateLimitedUntil],
  );
  const rateLimitedUntil = limits.length > 0 ? Math.max(...limits) : null;
  const plan = planGhRepair(states);
  if (!plan) {
    return {
      repaired: [],
      broken: states.filter((s) => !s.ok && s.rateLimitedUntil === undefined).map((s) => s.host),
      rateLimitedUntil,
    };
  }
  const repaired: string[] = [];
  const broken: string[] = [];
  for (const dst of plan.dst) {
    await caps.processRun(["/bin/sh", "-c", ghRepairCommand(plan.src, dst)]).catch(() => null);
    const after = await read(dst.host);
    (after?.ok ? repaired : broken).push(dst.host);
  }
  return { repaired, broken, rateLimitedUntil };
}

/** 使える claude-local の executor の ssh_host と OS (重複なし) */
export function claudeLocalHostPlatforms(executorsOut: unknown): Map<string, HostPlatform> {
  const hosts = new Map<string, HostPlatform>();
  for (const e of (
    executorsOut as {
      items?: { kind?: string; enabled?: boolean; config?: Record<string, unknown> }[];
    }
  ).items ?? []) {
    const host = e.config?.ssh_host;
    if (e.kind === "claude-local" && e.enabled !== false && typeof host === "string")
      hosts.set(host, hostPlatformOf(e.config));
  }
  return hosts;
}

/** 使える claude-local の executor の ssh_host (重複なし) */
export function claudeLocalHosts(executorsOut: unknown): string[] {
  return [...claudeLocalHostPlatforms(executorsOut).keys()];
}

export interface HostSweepResult {
  swept: { host: string; removed: string[] }[];
  ghRepaired: string[];
  ghBroken: string[];
  /** SSH が SSH_FAIL_LIMIT 回続けて失敗している host (見回りは30分おきなので、約1時間つながらない) */
  sshDown: string[];
  /** GitHub の API の上限に当たっている Mac があれば、上限が戻る時刻 (ms)。認証切れではない */
  ghRateLimitedUntil: number | null;
  /** 動いている lease に結びつかず片付けた Claude のセッションと Muse のサブチャット */
  staleSessions: SessionSweepResult;
}

export const SSH_FAIL_LIMIT = 2;
const SSH_PROBE_TIMEOUT_MS = 20_000;

/** executors のうち ssh_host のあるもの (enabled なもの、重複なし)。種類は問わない */
export function sshHostsOf(executorsOut: unknown): string[] {
  const hosts = new Set<string>();
  for (const e of (
    executorsOut as { items?: { enabled?: boolean; config?: Record<string, unknown> }[] }
  ).items ?? []) {
    const host = e.config?.ssh_host;
    if (e.enabled !== false && typeof host === "string" && host) hosts.add(host);
  }
  return [...hosts];
}

/** 常駐を使っている lease の ID。使い回した Worker (qt_exec_assign) の常駐は、最初の lease の名前のまま動き続ける */
export function inUseLeaseIds(
  leases: readonly { id: string; external_ref?: Record<string, unknown> | null }[],
): Set<string> {
  const ids = new Set<string>();
  for (const lease of leases) {
    ids.add(lease.id);
    const label = lease.external_ref?.host_label;
    if (typeof label === "string" && label.startsWith(LABEL_PREFIX)) {
      ids.add(label.slice(LABEL_PREFIX.length));
    }
    const from = lease.external_ref?.assigned_from_lease_id;
    if (typeof from === "string") ids.add(from);
  }
  return ids;
}

export async function sweepStaleHosts(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<HostSweepResult> {
  const empty: HostSweepResult = {
    swept: [],
    ghRepaired: [],
    ghBroken: [],
    sshDown: [],
    ghRateLimitedUntil: null,
    staleSessions: { sessions: [], museThreads: [] },
  };
  if (state.hostSweptAt && now - state.hostSweptAt < HOST_SWEEP_EVERY_MS) return empty;
  state.hostSweptAt = now;
  const [leasesOut, executorsOut] = await Promise.all([
    hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null),
  ]);
  if (!leasesOut || !executorsOut) return empty;
  const activeIds = inUseLeaseIds(
    (leasesOut as { items?: { id: string; external_ref?: Record<string, unknown> | null }[] })
      .items ?? [],
  );
  const hosts = claudeLocalHostPlatforms(executorsOut);
  const out: { host: string; removed: string[] }[] = [];
  // SSH の失敗は host ごとに続けて数える。自ホスト (ローカル実行) は SSH を通らないので数えない
  const reached = new Map<string, boolean>();
  for (const [host, platform] of hosts) {
    const listing = await runShellOnHost(
      caps,
      host,
      residentListShell(platform, LABEL_PREFIX),
    ).catch(() => null);
    if (listing && !listing.local) reached.set(host, listing.result.exitCode === 0);
    else if (!listing) reached.set(host, false);
    if (!listing || listing.result.exitCode !== 0) continue;
    const stale = staleLeaseIds(listing.result.stdout, activeIds);
    if (stale.length === 0) continue;
    const script = stale
      .flatMap((id) => [
        ...residentStopShell(platform, `${LABEL_PREFIX}${id}`),
        `rm -f "$HOME/.local/share/quartetto/settings-${id}.json"`,
      ])
      .join("\n");
    await runShellOnHost(caps, host, script).catch(() => null);
    out.push({ host, removed: stale });
  }
  // claude-local 以外 (Muse など) の ssh_host は、つながるかだけを確かめる
  for (const host of sshHostsOf(executorsOut)) {
    if (reached.has(host)) continue;
    const probe = await runShellOnHost(caps, host, "true", {
      timeoutMs: SSH_PROBE_TIMEOUT_MS,
    }).catch(() => null);
    if (!probe) reached.set(host, false);
    else if (!probe.local) reached.set(host, probe.result.exitCode === 0);
  }
  const failures: Record<string, number> = {};
  for (const [host, ok] of reached) {
    if (!ok) failures[host] = (state.sshFailures[host] ?? 0) + 1;
  }
  state.sshFailures = failures;
  const sshDown = Object.entries(failures)
    .filter(([, n]) => n >= SSH_FAIL_LIMIT)
    .map(([host]) => host);
  // 切れた認証は Worker の起動 (git fetch) まで誰も気づかないため、見回りで先に直す
  const gh = await checkGhAuth(caps, [...hosts.keys()]).catch(() => ({
    repaired: [],
    broken: [],
    rateLimitedUntil: null,
  }));
  const staleSessions = await sweepStaleSessions(
    caps,
    hubUrl,
    executorsOut,
    (leasesOut as { items?: { id: string; external_ref?: Record<string, unknown> | null }[] })
      .items ?? [],
    now,
  ).catch(() => empty.staleSessions);
  return {
    swept: out,
    ghRepaired: gh.repaired,
    ghBroken: gh.broken,
    sshDown,
    ghRateLimitedUntil: gh.rateLimitedUntil,
    staleSessions,
  };
}
