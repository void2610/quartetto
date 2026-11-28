// Conductor 側の SSH 準備 (6.13, RL-07)。session.start と起床ループの tick から呼ばれる。
// 一時鍵を作り、Hub から host ごとの証明書を取り、~/.ssh/config に中継経由の Host を書く。
// ホスト鍵は executor の config.ssh_host_key を known_hosts に固定する。
// ssh_host_key が無い host は、初回接続で鍵を信用する方式を使わないため設定を書かず警告する。
import type { Caps } from "./caps.js";
import { NO_SELF_HOST, isSelfHost } from "./host-shell.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** 証明書の有効期限 (1時間) より短い間隔で取り直す */
export const SSH_SETUP_INTERVAL_MS = 50 * 60_000;

const CONFIG_BEGIN = "# >>> quartetto (RL-07)";
const CONFIG_END = "# <<< quartetto";

export interface SshHostConfig {
  host: string;
  user: string;
  hostKey?: string;
}

interface ExecutorLike {
  config?: Record<string, unknown>;
}

/** executor の一覧から、SSH の対象になる host を集める (config.ssh_host と ssh_user が要る) */
export function collectSshHosts(executors: ExecutorLike[]): SshHostConfig[] {
  const byHost = new Map<string, SshHostConfig>();
  for (const executor of executors) {
    const config = executor.config ?? {};
    const host = config.ssh_host;
    const user = config.ssh_user;
    if (typeof host !== "string" || !host || typeof user !== "string" || !user) continue;
    if (byHost.has(host)) continue;
    const hostKey = config.ssh_host_key;
    byHost.set(host, {
      host,
      user,
      hostKey: typeof hostKey === "string" && hostKey ? hostKey : undefined,
    });
  }
  return [...byHost.values()];
}

export interface SshHostPaths {
  host: string;
  user: string;
  keyPath: string;
  certPath: string;
  knownHostsPath: string;
}

/** ~/.ssh/config に書く quartetto の区画 */
export function buildSshConfigSection(hosts: SshHostPaths[]): string {
  const lines = [CONFIG_BEGIN];
  for (const h of hosts) {
    lines.push(
      `Host ${h.host}`,
      `  HostName ${h.host}`,
      `  User ${h.user}`,
      `  IdentityFile ${h.keyPath}`,
      `  CertificateFile ${h.certPath}`,
      "  ProxyCommand qt-relay connect %h",
      `  UserKnownHostsFile ${h.knownHostsPath}`,
      "  StrictHostKeyChecking yes",
    );
  }
  lines.push(CONFIG_END);
  return `${lines.join("\n")}\n`;
}

/** 既存の ~/.ssh/config に quartetto の区画を差し込む (既にあれば置き換える) */
export function mergeSshConfig(existing: string, section: string): string {
  const begin = existing.indexOf(CONFIG_BEGIN);
  const end = existing.indexOf(CONFIG_END);
  if (begin >= 0 && end > begin) {
    const endOfLine = existing.indexOf("\n", end);
    const tail = endOfLine >= 0 ? existing.slice(endOfLine + 1) : "";
    return `${existing.slice(0, begin)}${section}${tail}`;
  }
  const head = existing && !existing.endsWith("\n") ? `${existing}\n` : existing;
  return `${head}${section}`;
}

async function writeFile(caps: Caps, path: string, content: string): Promise<boolean> {
  try {
    await caps.fsWrite(path, content);
    return true;
  } catch {
    return false;
  }
}

async function readFile(caps: Caps, path: string): Promise<string | null> {
  try {
    return await caps.fsRead(path);
  } catch {
    return null;
  }
}

/** RL-07 の実処理。問題があれば false (呼び出し側は落とさない) */
export async function setupSsh(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
): Promise<boolean> {
  const homeResult = await caps.processRun(["printenv", "HOME"]);
  const home = homeResult.exitCode === 0 ? homeResult.stdout.trim() : "";
  if (!home) return false;
  const sshDir = `${home}/.ssh`;
  const keyDir = `${sshDir}/quartetto`;
  const keyPath = `${keyDir}/id_ed25519`;
  const knownHostsPath = `${sshDir}/quartetto_known_hosts`;

  await caps.processRun(["mkdir", "-p", keyDir]);
  const keyExists = await caps.fsExists(keyPath).catch(() => false);
  if (!keyExists) {
    const gen = await caps.processRun([
      "ssh-keygen",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      keyPath,
      "-C",
      "quartetto-conductor",
    ]);
    if (gen.exitCode !== 0) return false;
  }
  const publicKey = (await readFile(caps, `${keyPath}.pub`))?.trim() ?? "";
  if (!publicKey) return false;

  const executorsOut = (await hubGet(caps.fetch, hubUrl, "/v1/executors")) as {
    items?: ExecutorLike[];
  };
  // FIX-32 (5): 自ホストへはローカルで実行するため、証明書も ~/.ssh/config の Host も要らない
  const self = caps.selfHost ? await caps.selfHost().catch(() => NO_SELF_HOST) : NO_SELF_HOST;
  const hosts = collectSshHosts(executorsOut.items ?? []).filter((h) => !isSelfHost(h.host, self));

  const ready: SshHostPaths[] = [];
  const knownHostsLines: string[] = [];
  for (const h of hosts) {
    if (!h.hostKey) {
      caps.uiLog(
        `quartetto: host ${h.host} の executor に ssh_host_key が無いため、SSH 設定を書きません (RL-07)`,
      );
      continue;
    }
    const certOut = (await hubPost(caps.fetch, hubUrl, "/v1/ssh/cert", {
      public_key: publicKey,
      host: h.host,
    })) as { certificate?: string };
    if (!certOut.certificate) return false;
    const certPath = `${keyPath}-${h.host}-cert.pub`;
    if (!(await writeFile(caps, certPath, `${certOut.certificate}\n`))) return false;
    knownHostsLines.push(`${h.host} ${h.hostKey}`);
    ready.push({ host: h.host, user: h.user, keyPath, certPath, knownHostsPath });
  }

  if (ready.length > 0) {
    if (!(await writeFile(caps, knownHostsPath, `${knownHostsLines.join("\n")}\n`))) return false;
    const existing = (await readFile(caps, `${sshDir}/config`)) ?? "";
    const merged = mergeSshConfig(existing, buildSshConfigSection(ready));
    if (!(await writeFile(caps, `${sshDir}/config`, merged))) return false;
  }

  state.sshSetupLastAt = now.toISOString();
  return true;
}

/** 前回の実行から50分以上空いているときだけ RL-07 を行う。失敗しても例外にしない */
export async function maybeSetupSsh(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
): Promise<boolean> {
  const last = state.sshSetupLastAt ? Date.parse(state.sshSetupLastAt) : 0;
  if (last && now.getTime() - last < SSH_SETUP_INTERVAL_MS) return false;
  try {
    return await setupSsh(caps, hubUrl, now);
  } catch {
    return false;
  }
}
