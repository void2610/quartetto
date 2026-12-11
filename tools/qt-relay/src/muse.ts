// qt-muse-ssh の本体。Muse の VM の OS や道具が分からないため、ssh と ssh-keygen のほかには頼らない
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Hub が配るときにこの文字列を自分の URL に置き換える */
const BAKED_HUB_URL = "__QUARTETTO_HUB_URL__";

/** 証明書 (1時間) の残りがこれを切ったら取り直す */
export const CERT_RENEW_MARGIN_MS = 10 * 60_000;

/** 親の接続を残す時間。中継が無通信の stream を閉じる 10 分 (RL-06) より先に、親が自分で抜けるようにする */
export const MUSE_CONTROL_PERSIST = "5m";

/** 親の接続を張る間のロック。これより古いロックは、落ちた呼び出しの残りとして外す */
const MASTER_LOCK_STALE_MS = 60_000;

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
      // 親の接続は ensureMaster だけが張る。ssh が自分で張ると ProxyCommand が呼び出し元の標準エラーを握ったまま残るため
      "  ControlMaster no",
      `  ControlPath ${quote(controlPath(paths))}`,
      // 中継の先で接続が消えても ssh は気づかず待ち続けるので、90 秒で切って呼び出し元に失敗を返す
      "  ServerAliveInterval 30",
      "  ServerAliveCountMax 3",
      `  UserKnownHostsFile ${quote(paths.knownHostsPath)}`,
      "  GlobalKnownHostsFile /dev/null",
      "  StrictHostKeyChecking yes",
      "  BatchMode yes",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** %C (接続の条件のハッシュ) で、UNIX ソケットの長さの上限に収める */
export function controlPath(paths: MusePaths): string {
  return join(paths.dir, "cm-%C");
}

export type SpawnSyncLike = (
  command: string,
  args: string[],
  options: { stdio: "ignore"; timeout: number },
) => { status: number | null };

/** その host への親の接続が生きているか (ソケットを見るだけで、中継には出ない) */
export function masterAlive(
  paths: MusePaths,
  host: string,
  run: SpawnSyncLike = spawnSync,
): boolean {
  const r = run("ssh", ["-F", paths.configPath, "-O", "check", host], {
    stdio: "ignore",
    timeout: 10_000,
  });
  return r.status === 0;
}

function withLock<T>(dir: string, fn: () => T, now: () => number): T {
  const lock = join(dir, "cm.lock");
  const deadline = now() + 30_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (now() - statSync(lock).mtimeMs > MASTER_LOCK_STALE_MS) rmdirSync(lock);
      } catch {
        // 外し合いで消えていれば、次の mkdir で取れる
      }
      if (now() > deadline) return fn();
      spawnSync("sleep", ["0.2"]);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // 外し済みなら何もしない
    }
  }
}

/**
 * 1 コマンドごとの ssh の張り直しが中継の上りの大半を占めるため、host ごとに親の接続を 1 本張って使い回す。
 * 親と ProxyCommand は標準入出力を捨てて起動し、呼び出し元のパイプを握らせない
 */
export function ensureMaster(
  paths: MusePaths,
  host: string,
  run: SpawnSyncLike = spawnSync,
  now: () => number = Date.now,
): boolean {
  return withLock(
    paths.dir,
    () => {
      if (masterAlive(paths, host, run)) return true;
      const r = run(
        "ssh",
        [
          "-F",
          paths.configPath,
          "-f",
          "-N",
          "-o",
          "ControlMaster=yes",
          "-o",
          `ControlPersist=${MUSE_CONTROL_PERSIST}`,
          host,
        ],
        { stdio: "ignore", timeout: 60_000 },
      );
      return r.status === 0;
    },
    now,
  );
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
