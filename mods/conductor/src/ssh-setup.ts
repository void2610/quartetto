// Conductor 側の SSH 準備 (6.13, RL-07)。session.start と起床ループの tick から呼ばれる。
// 一時鍵を作り、Hub から host ごとの証明書を取り、~/.ssh/quartetto/config に中継経由の Host を書く。
// ~/.ssh/config は sops の管理下で darwin-rebuild のたびに上書きされるため触らない (FIX-37)。
// nix-config の /etc/ssh/ssh_config.d/060-quartetto-relay.conf がこのファイルを Include する。
// ホスト鍵は executor の config.ssh_host_key を known_hosts に固定する。
// ssh_host_key が無い host は、初回接続で鍵を信用する方式を使わないため設定を書かず警告する。
import { relayHostOf } from "@quartetto/core/pure/relay";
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
  direct?: boolean;
}

interface HostLike {
  config?: Record<string, unknown>;
}

/** 台の一覧から、SSH の対象になる台を中継名で集める (config.ssh_host と ssh_user が要る)。使わないにした台も入る道は残す */
export function collectSshHosts(hosts: HostLike[]): SshHostConfig[] {
  const byHost = new Map<string, SshHostConfig>();
  for (const row of hosts) {
    const config = row.config ?? {};
    const host = relayHostOf(config);
    const user = config.ssh_user;
    if (!host || typeof user !== "string" || !user) continue;
    if (byHost.has(host)) continue;
    const hostKey = config.ssh_host_key;
    byHost.set(host, {
      host,
      user,
      hostKey: typeof hostKey === "string" && hostKey ? hostKey : undefined,
      ...(config.direct_ssh === true ? { direct: true } : {}),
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
  direct?: boolean;
}

/** 中継 (Cloudflare) が落ちても、tailnet で sshd に直接届く台 (config.direct_ssh) へは直接つなぐ。Tailscale SSH の確認が要る台には付けない */
const DIRECT_FALLBACK_PROXY = `  ProxyCommand sh -c 'qt-relay connect "$0" || exec nc "$0" "$1"' %h %p`;

/** ~/.ssh/quartetto/config に書く quartetto の区画 */
export function buildSshConfigSection(hosts: SshHostPaths[]): string {
  const lines = [CONFIG_BEGIN];
  for (const h of hosts) {
    lines.push(
      `Host ${h.host}`,
      `  HostName ${h.host}`,
      `  User ${h.user}`,
      `  IdentityFile ${h.keyPath}`,
      `  CertificateFile ${h.certPath}`,
      h.direct ? DIRECT_FALLBACK_PROXY : "  ProxyCommand qt-relay connect %h",
      `  UserKnownHostsFile ${h.knownHostsPath}`,
      "  StrictHostKeyChecking yes",
    );
  }
  lines.push(CONFIG_END);
  return `${lines.join("\n")}\n`;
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

  const hostsOut = (await hubGet(caps.fetch, hubUrl, "/v1/hosts")) as {
    items?: HostLike[];
  };
  // FIX-32 (5): 自ホストへはローカルで実行するため、証明書も Host の区画も要らない
  const self = caps.selfHost ? await caps.selfHost().catch(() => NO_SELF_HOST) : NO_SELF_HOST;
  const hosts = collectSshHosts(hostsOut.items ?? []).filter((h) => !isSelfHost(h.host, self));

  const ready: SshHostPaths[] = [];
  const knownHostsLines: string[] = [];
  let failed = false;
  for (const h of hosts) {
    if (!h.hostKey) {
      caps.uiLog(
        `quartetto: host ${h.host} の executor に ssh_host_key が無いため、SSH 設定を書きません (RL-07)`,
      );
      continue;
    }
    // 1台の発行の失敗で残りの host の証明書まで古いまま切らさない
    const certOut = (await hubPost(caps.fetch, hubUrl, "/v1/ssh/cert", {
      public_key: publicKey,
      host: h.host,
    }).catch((e: unknown) => {
      caps.uiLog(`quartetto: host ${h.host} の SSH 証明書を取れませんでした: ${String(e)}`);
      return {};
    })) as { certificate?: string };
    if (!certOut.certificate) {
      failed = true;
      continue;
    }
    const certPath = `${keyPath}-${h.host}-cert.pub`;
    if (!(await writeFile(caps, certPath, `${certOut.certificate}\n`))) return false;
    knownHostsLines.push(`${h.host} ${h.hostKey}`);
    ready.push({
      host: h.host,
      user: h.user,
      keyPath,
      certPath,
      knownHostsPath,
      ...(h.direct ? { direct: true } : {}),
    });
  }

  if (
    ready.length > 0 &&
    !(await writeFile(caps, knownHostsPath, `${knownHostsLines.join("\n")}\n`))
  )
    return false;
  // Host が無くても印だけの区画を置く (起床ループが毎回「区画が無い」と見て書き直さないため)
  const configPath = `${keyDir}/config`;
  if (!(await writeFile(caps, configPath, buildSshConfigSection(ready)))) return false;
  await caps.processRun(["chmod", "600", configPath]);

  if (failed) return false;
  state.sshSetupLastAt = now.toISOString();
  return true;
}

/** 区画のファイルが無い、または区画の印が無いか (起床ループは間隔を待たずに書き直す) */
async function sectionMissing(caps: Caps): Promise<boolean> {
  try {
    const home = await caps.processRun(["printenv", "HOME"]);
    const dir = home.exitCode === 0 ? home.stdout.trim() : "";
    if (!dir) return false;
    const text = await readFile(caps, `${dir}/.ssh/quartetto/config`);
    return text === null || !text.includes(CONFIG_BEGIN);
  } catch {
    return false;
  }
}

/** 前回の実行から50分以上空いているか、区画のファイルが無いときに RL-07 を行う。失敗しても例外にしない */
export async function maybeSetupSsh(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
): Promise<boolean> {
  const last = state.sshSetupLastAt ? Date.parse(state.sshSetupLastAt) : 0;
  if (last && now.getTime() - last < SSH_SETUP_INTERVAL_MS && !(await sectionMissing(caps)))
    return false;
  try {
    return await setupSsh(caps, hubUrl, now);
  } catch {
    return false;
  }
}
