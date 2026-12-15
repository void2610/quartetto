import type { Caps, ProcessRun } from "./caps.js";

// ssh は引数を空白でつないで相手のシェルに解釈させるため、引数ごとに単一引用符で包む。
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

/**
 * ホストのパスをシェルで読める形にする。~/ で始まるパスは単引用符の中では展開されないので、
 * $HOME を引用符の外に出し、残りを単引用符で包む。~/ で始まらなければ shellQuote そのまま
 */
export function shellQuoteHomePath(path: string): string {
  return path.startsWith("~/") ? `"$HOME"/${shellQuote(path.slice(2))}` : shellQuote(path);
}

// Mac の pgrep は自分の祖先を一覧から外し、Conductor の子から Conductor 自身の remote-control を見落とすので ps で探す。
// 正規表現を [^ ]* にして、この行を引数に含むシェル自身に当たらないようにする
export const REMOTE_CONTROL_PIDS_SHELL = `ps -axo pid=,args= 2>/dev/null | grep -E "claude[^ ]* remote-control" | awk '{print $1}'`;

export interface SelfHost {
  /** QT_RELAY_HOST (中継での自ホスト名。Conductor の台 / もう1台の Mac) */
  relayHost: string | null;
  /** hostname の出力 (例 <Mac の名前>server、Macintosh.local) */
  hostname: string | null;
}

export const NO_SELF_HOST: SelfHost = { relayHost: null, hostname: null };

function lower(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase();
}

// Windows の台の ssh_host は待ち受けの番号を含む ssh://user@host:port で書かれるため、ホスト名だけを比べる
function hostPart(sshHost: string): string {
  return /^ssh:\/\/(?:[^@/]+@)?([^:/]+)/i.exec(sshHost.trim())?.[1] ?? sshHost;
}

/** hostname は <Mac の名前>server のように中継名 (Conductor の台) と違うため、QT_RELAY_HOST とも比べる */
export function isSelfHost(sshHost: string, self: SelfHost): boolean {
  const target = lower(hostPart(sshHost));
  if (!target) return false;
  const hostname = lower(self.hostname);
  const candidates = [lower(self.relayHost), hostname, hostname.split(".")[0] ?? ""];
  return candidates.some((name) => name !== "" && name === target);
}

export async function detectSelfHost(run: ProcessRun): Promise<SelfHost> {
  const read = async (argv: string[]): Promise<string | null> => {
    try {
      const res = await run(argv);
      return res.exitCode === 0 ? res.stdout.trim() || null : null;
    } catch {
      return null;
    }
  };
  return {
    relayHost: await read(["printenv", "QT_RELAY_HOST"]),
    hostname: await read(["hostname"]),
  };
}

async function onSelf(caps: Caps, host: string): Promise<boolean> {
  const self = caps.selfHost ? await caps.selfHost().catch(() => NO_SELF_HOST) : NO_SELF_HOST;
  return isSelfHost(host, self);
}

/** 自ホストへは中継と証明書を経ず、ローカルで実行する (FIX-32 (5)) */
export async function runShellOnHost(
  caps: Caps,
  host: string,
  script: string,
  init?: { timeoutMs?: number; stdin?: string },
): Promise<{ result: Awaited<ReturnType<ProcessRun>>; local: boolean }> {
  const local = await onSelf(caps, host);
  const argv = local ? ["/bin/sh", "-c", script] : ["ssh", host, script];
  const result = init ? await caps.processRun(argv, init) : await caps.processRun(argv);
  return { result, local };
}

export async function runArgvOnHost(
  caps: Caps,
  host: string,
  argv: readonly string[],
  timeoutMs?: number,
): Promise<{ result: Awaited<ReturnType<ProcessRun>>; local: boolean }> {
  const local = await onSelf(caps, host);
  const cmd = local ? [...argv] : ["ssh", host, shellJoin(argv)];
  const result =
    timeoutMs === undefined
      ? await caps.processRun(cmd)
      : await caps.processRun(cmd, { timeoutMs });
  return { result, local };
}

// 送り先のホストにある設定を使うため、シェルで展開する
export const connectionFileShell =
  "${QT_CONNECTION_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/quartetto/connection.json}";
