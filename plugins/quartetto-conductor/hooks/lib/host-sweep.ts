// 閉じた lease の Worker の常駐 (io.quartetto.qt-host-<lease>) が Mac に残っていれば片付ける。
// 取り消しや起動の失敗の途中で落ちると残り、閉じた後も remote-control が動き続けるため
import type { Caps } from "./caps.js";
import { runShellOnHost } from "./host-shell.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";

export const HOST_SWEEP_EVERY_MS = 30 * 60_000;
const LABEL_PREFIX = "io.quartetto.qt-host-";

/** 常駐の plist の名前の一覧から、動いている lease に無いものの lease id を返す */
export function staleLeaseIds(listing: string, activeIds: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const line of listing.split("\n")) {
    const m = line.trim().match(/io\.quartetto\.qt-host-(lse_[0-9a-f]{16})\.plist$/);
    if (m?.[1] && !activeIds.has(m[1])) ids.add(m[1]);
  }
  return [...ids];
}

export async function sweepStaleHosts(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<{ host: string; removed: string[] }[]> {
  if (state.hostSweptAt && now - state.hostSweptAt < HOST_SWEEP_EVERY_MS) return [];
  state.hostSweptAt = now;
  const [leasesOut, executorsOut] = await Promise.all([
    hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null),
  ]);
  if (!leasesOut || !executorsOut) return [];
  const activeIds = new Set(
    ((leasesOut as { items?: { id: string }[] }).items ?? []).map((l) => l.id),
  );
  const hosts = new Set<string>();
  for (const e of (
    executorsOut as {
      items?: { kind?: string; enabled?: boolean; config?: { ssh_host?: unknown } }[];
    }
  ).items ?? []) {
    if (e.kind === "claude-local" && e.enabled !== false && typeof e.config?.ssh_host === "string")
      hosts.add(e.config.ssh_host);
  }
  const out: { host: string; removed: string[] }[] = [];
  for (const host of hosts) {
    const listing = await runShellOnHost(
      caps,
      host,
      `ls "$HOME/Library/LaunchAgents/" 2>/dev/null | grep '^${LABEL_PREFIX}' || true`,
    ).catch(() => null);
    if (!listing || listing.result.exitCode !== 0) continue;
    const stale = staleLeaseIds(listing.result.stdout, activeIds);
    if (stale.length === 0) continue;
    const script = stale
      .flatMap((id) => [
        `/bin/launchctl bootout "gui/$(id -u)/${LABEL_PREFIX}${id}" 2>/dev/null || true`,
        `rm -f "$HOME/Library/LaunchAgents/${LABEL_PREFIX}${id}.plist"`,
        `rm -f "$HOME/.local/share/quartetto/settings-${id}.json"`,
      ])
      .join("\n");
    await runShellOnHost(caps, host, script).catch(() => null);
    out.push({ host, removed: stale });
  }
  return out;
}
