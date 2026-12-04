// 実行先 (ssh_host を持つ enabled な executor) の生き死にを10分おきに軽い ssh で確かめる。
// 電源断・Windows Update の再起動で Worker ごと止まっても、人間より先に気づくため
import type { Caps } from "./caps.js";
import { NO_SELF_HOST, isSelfHost } from "./host-shell.js";
import { sshHostsOf } from "./host-sweep.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";

export const HOST_ALIVE_EVERY_MS = 10 * 60_000;
export const HOST_ALIVE_FAIL_LIMIT = 3;
const PROBE_TIMEOUT_MS = 15_000;

export interface HostAliveResult {
  /** 続けて届かなくなった (今回はじめて限度に達した) 実行先。最後に届いた時刻 (ms、無ければ null) */
  down: { host: string; lastOkAt: number | null }[];
  /** 届かなかった実行先に、また届いた */
  recovered: string[];
}

const EMPTY: HostAliveResult = { down: [], recovered: [] };

export async function checkHostsAlive(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<HostAliveResult> {
  if (state.hostAliveAt && now - state.hostAliveAt < HOST_ALIVE_EVERY_MS) return EMPTY;
  state.hostAliveAt = now;
  const executorsOut = await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null);
  if (!executorsOut) return EMPTY;
  const self = caps.selfHost ? await caps.selfHost().catch(() => NO_SELF_HOST) : NO_SELF_HOST;
  const hosts = sshHostsOf(executorsOut).filter((h) => !isSelfHost(h, self));
  const result: HostAliveResult = { down: [], recovered: [] };
  const next: typeof state.hostAlive = {};
  for (const host of hosts) {
    const prev = state.hostAlive[host] ?? { fails: 0, lastOkAt: null, notified: false };
    const probe = await caps
      .processRun(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, "true"], {
        timeoutMs: PROBE_TIMEOUT_MS,
      })
      .catch(() => null);
    if (probe?.exitCode === 0) {
      if (prev.notified) result.recovered.push(host);
      next[host] = { fails: 0, lastOkAt: now, notified: false };
      continue;
    }
    const fails = prev.fails + 1;
    // 届かない間は1回だけ出す
    const notify = fails >= HOST_ALIVE_FAIL_LIMIT && !prev.notified;
    if (notify) result.down.push({ host, lastOkAt: prev.lastOkAt });
    next[host] = { fails, lastOkAt: prev.lastOkAt, notified: prev.notified || notify };
  }
  // enabled でなくなった実行先の数えは捨てる
  state.hostAlive = next;
  return result;
}
