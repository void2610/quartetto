// qt-muse-ssh の本体。Muse の VM の OS や道具が分からないため、ssh と ssh-keygen のほかには頼らない
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Hub が配るときにこの文字列を自分の URL に置き換える */
const BAKED_HUB_URL = "__QUARTETTO_HUB_URL__";

/** 証明書 (1時間) の残りがこれを切ったら取り直す */
export const CERT_RENEW_MARGIN_MS = 10 * 60_000;

export class MuseUsageError extends Error {}

export interface MuseConfig {
  hubUrl: string;
  key: string;
}

export function resolveMuseConfig(env: NodeJS.ProcessEnv, baked = BAKED_HUB_URL): MuseConfig {
  const key = env.QT_MUSE_KEY?.trim();
  if (!key) throw new MuseUsageError("QT_MUSE_KEY が設定されていません");
  const hubUrl = (env.QT_HUB_URL?.trim() || (baked.startsWith("http") ? baked : "")).replace(
    /\/+$/,
    "",
  );
  if (!hubUrl) throw new MuseUsageError("QT_HUB_URL が設定されていません");
  return { hubUrl, key };
}

export interface MusePaths {
  dir: string;
  keyPath: string;
  configPath: string;
  knownHostsPath: string;
  statePath: string;
  certPath: (host: string) => string;
}

export function musePaths(home: string = homedir()): MusePaths {
  const dir = join(home, ".ssh", "quartetto");
  const keyPath = join(dir, "muse_ed25519");
  return {
    dir,
    keyPath,
    configPath: join(dir, "config"),
    knownHostsPath: join(dir, "muse_known_hosts"),
    statePath: join(dir, "muse_certs.json"),
    certPath: (host) => `${keyPath}-${host}-cert.pub`,
  };
}

export interface MuseHost {
  host: string;
  user: string;
  host_key: string;
}

/** ssh_config の値は空白を含みうるので二重引用符で囲む */
function quote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

export function buildMuseSshConfig(
  hosts: MuseHost[],
  paths: MusePaths,
  proxyArgv: string[],
): string {
  const lines = ["# qt-muse-ssh が書く。手で直さない"];
  for (const h of hosts) {
    lines.push(
      `Host ${h.host}`,
      `  HostName ${h.host}`,
      `  User ${h.user}`,
      `  IdentityFile ${quote(paths.keyPath)}`,
      `  CertificateFile ${quote(paths.certPath(h.host))}`,
      "  IdentitiesOnly yes",
      "  IdentityAgent none",
      `  ProxyCommand ${[...proxyArgv.map(quote), "%h"].join(" ")}`,
      `  UserKnownHostsFile ${quote(paths.knownHostsPath)}`,
      "  GlobalKnownHostsFile /dev/null",
      "  StrictHostKeyChecking yes",
      "  BatchMode yes",
    );
  }
  return `${lines.join("\n")}\n`;
}

export function needsRenewal(validBefore: string | undefined, now: number): boolean {
  if (!validBefore) return true;
  const until = Date.parse(validBefore);
  return Number.isNaN(until) || until - now < CERT_RENEW_MARGIN_MS;
}

export interface MuseDeps {
  fetchFn: typeof fetch;
  paths: MusePaths;
  config: MuseConfig;
  /** ProxyCommand に書く、この道具自身を起動する引数 (node と自分のパス) */
  selfArgv: string[];
  now?: () => number;
  log?: (message: string) => void;
}

async function hubJson(deps: MuseDeps, path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${deps.config.key}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await deps.fetchFn(`${deps.config.hubUrl}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`Hub ${path} が ${res.status} を返しました: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function ensureKey(paths: MusePaths): string {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.keyPath)) {
    const gen = spawnSync(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", "quartetto-muse", "-f", paths.keyPath],
      { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
    );
    if (gen.error || gen.status !== 0) {
      throw new Error(`ssh-keygen に失敗しました: ${gen.error?.message ?? gen.stderr}`);
    }
  }
  return readFileSync(`${paths.keyPath}.pub`, "utf8").trim();
}

function readState(paths: MusePaths): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(paths.statePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** 対象の host の証明書を (期限が近ければ) 取り直し、config と known_hosts を書く */
export async function prepareHost(deps: MuseDeps, host: string): Promise<void> {
  const { paths } = deps;
  const now = deps.now ?? (() => Date.now());
  const { items } = (await hubJson(deps, "/v1/muse/hosts")) as { items: MuseHost[] };
  if (!items.some((h) => h.host === host)) {
    const known = items.map((h) => h.host).join(", ") || "なし";
    throw new MuseUsageError(`host ${host} にはこの鍵で入れません (入れる host: ${known})`);
  }
  const publicKey = ensureKey(paths);
  const state = readState(paths);
  if (!existsSync(paths.certPath(host)) || needsRenewal(state[host], now())) {
    const out = (await hubJson(deps, "/v1/ssh/cert", {
      method: "POST",
      body: JSON.stringify({ public_key: publicKey, host }),
    })) as { certificate: string; valid_before: string };
    writeFileSync(paths.certPath(host), `${out.certificate}\n`, { mode: 0o600 });
    state[host] = out.valid_before;
    writeFileSync(paths.statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    deps.log?.(`qt-muse-ssh: ${host} の証明書を取りました (期限 ${out.valid_before})`);
  }
  // 証明書を持っている host だけを config に書く (無い CertificateFile を ssh が警告するため)
  const ready = items.filter((h) => existsSync(paths.certPath(h.host)));
  writeFileSync(
    paths.knownHostsPath,
    `${ready.map((h) => `${h.host} ${h.host_key}`).join("\n")}\n`,
    { mode: 0o600 },
  );
  const proxyArgv = [...deps.selfArgv, "proxy", "--hub", deps.config.hubUrl];
  writeFileSync(paths.configPath, buildMuseSshConfig(ready, paths, proxyArgv), { mode: 0o600 });
}

/** ssh を config つきで起動し、その終了コードを返す */
export function runSsh(paths: MusePaths, host: string, command: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("ssh", ["-F", paths.configPath, host, ...command], { stdio: "inherit" });
    child.on("error", (err) => {
      console.error(`ssh を起動できませんでした: ${err.message}`);
      resolve(127);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}
