#!/usr/bin/env node
// relay-agent (6.13, RL-01, RL-02)。Conductor の稼働ホスト / もう1台の Mac で launchd 常駐する。
// Hub の RelayHub へ WebSocket で外向きに接続し続け、sshd (127.0.0.1:22) へつなぐ。
// 接続先は 127.0.0.1:22 だけ (KEY-03)。それ以外の宛先には接続しない。
// 環境変数: QT_HUB_URL (必須)、QT_RELAY_HOST (必須)、
// QT_RELAY_TOKEN_FILE (sops-nix が置いたトークンのファイル。FIX-15、キーチェーンは使わない)
import { readFileSync, realpathSync } from "node:fs";
import { type Socket, connect as netConnect } from "node:net";
import WebSocket from "ws";
import { RelayAgent, type TcpSocketLike, nextBackoffMs } from "./agent.js";
import { defaultProbeDeps, probeHost, sendHostReport } from "./host-report.js";
import { defaultReviveDeps, reviveConductor, stopConductor } from "./power.js";

export const PING_INTERVAL_MS = 20_000; // 20秒ごとに ping (RL-01)

/** Hub の URL (http/https) からエージェントの WebSocket URL を作る */
export function hubToWsUrl(hubUrl: string, host: string): string {
  const url = new URL(hubUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/relay/${encodeURIComponent(host)}/agent`;
  url.search = "";
  return url.toString();
}

export interface AgentConfig {
  hubUrl: string;
  host: string;
  token: string;
  /** sshd のポート。宛先は常に 127.0.0.1 (KEY-03)。既定は22、検証用にだけ変える */
  sshPort: number;
}

export function resolveAgentConfig(
  env: NodeJS.ProcessEnv,
  readTokenFile: (path: string) => string | undefined = defaultReadTokenFile,
): AgentConfig {
  const hubUrl = env.QT_HUB_URL;
  if (!hubUrl) throw new Error("QT_HUB_URL が設定されていません");
  const host = env.QT_RELAY_HOST;
  if (!host) throw new Error("QT_RELAY_HOST が設定されていません");
  // トークンは sops-nix が置いたファイルから読む (FIX-15)。RELAY_AGENT_TOKEN は開発用
  let token: string | undefined;
  if (env.QT_RELAY_TOKEN_FILE) {
    token = readTokenFile(env.QT_RELAY_TOKEN_FILE);
    if (!token) {
      throw new Error(
        `QT_RELAY_TOKEN_FILE (${env.QT_RELAY_TOKEN_FILE}) からトークンを読めませんでした`,
      );
    }
  } else {
    token = env.RELAY_AGENT_TOKEN;
  }
  if (!token) throw new Error("QT_RELAY_TOKEN_FILE が設定されていません");
  const sshPort = Number(env.QT_RELAY_SSH_PORT ?? "22");
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error("QT_RELAY_SSH_PORT が不正です");
  }
  return { hubUrl, host, token, sshPort };
}

function defaultReadTokenFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

// --- FIX-28: 再起動の直後は sops-nix がまだトークンのファイルを置いて
// いないことがある。終了せず、間隔を広げながら最大10分待って読み直す ---

export const TOKEN_WAIT_MAX_MS = 10 * 60 * 1000;
export const TOKEN_WAIT_INITIAL_MS = 1000;
export const TOKEN_WAIT_MAX_INTERVAL_MS = 30_000;

export interface TokenWaitDeps {
  read: () => string | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
}

/** トークンが読めるまで待つ。読み直しの間隔は1秒から最大30秒へ広げる */
export async function waitForToken(deps: TokenWaitDeps, path: string): Promise<string> {
  const started = deps.now();
  let interval = TOKEN_WAIT_INITIAL_MS;
  for (;;) {
    const token = deps.read();
    if (token) return token;
    const elapsed = deps.now() - started;
    if (elapsed >= TOKEN_WAIT_MAX_MS) {
      throw new Error(`QT_RELAY_TOKEN_FILE (${path}) が 10 分待っても読めませんでした`);
    }
    deps.log(
      `relay-agent: トークンのファイルを待っています (${path}, 経過 ${Math.floor(elapsed / 1000)} 秒)`,
    );
    await deps.sleep(Math.min(interval, TOKEN_WAIT_MAX_MS - elapsed));
    interval = Math.min(interval * 2, TOKEN_WAIT_MAX_INTERVAL_MS);
  }
}

/** 起動用の設定解決。トークンのファイルが無ければ waitForToken で待つ (FIX-28) */
export async function resolveAgentConfigAsync(
  env: NodeJS.ProcessEnv,
  deps: {
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    log: (message: string) => void;
  },
  readTokenFile: (path: string) => string | undefined = defaultReadTokenFile,
): Promise<AgentConfig> {
  const hubUrl = env.QT_HUB_URL;
  if (!hubUrl) throw new Error("QT_HUB_URL が設定されていません");
  const host = env.QT_RELAY_HOST;
  if (!host) throw new Error("QT_RELAY_HOST が設定されていません");
  const sshPort = Number(env.QT_RELAY_SSH_PORT ?? "22");
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error("QT_RELAY_SSH_PORT が不正です");
  }
  let token: string | undefined;
  if (env.QT_RELAY_TOKEN_FILE) {
    const path = env.QT_RELAY_TOKEN_FILE;
    token = await waitForToken({ ...deps, read: () => readTokenFile(path) }, path);
  } else {
    token = env.RELAY_AGENT_TOKEN?.trim() || undefined;
  }
  if (!token) throw new Error("QT_RELAY_TOKEN_FILE が設定されていません");
  return { hubUrl, host, token, sshPort };
}

/** sshd への接続。宛先は 127.0.0.1 に固定 (RL-02, KEY-03)。ポートだけ検証用に変えられる */
function connectSshd(port: number): TcpSocketLike {
  const socket: Socket = netConnect({ host: "127.0.0.1", port });
  socket.setNoDelay(true);
  return {
    write: (data) => {
      socket.write(data);
    },
    end: () => {
      socket.end();
    },
    onData: (cb) => {
      socket.on("data", (data: Buffer) => cb(new Uint8Array(data)));
    },
    onClose: (cb) => {
      socket.on("close", cb);
      socket.on("error", () => socket.destroy());
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** つなぐたびに台の OS と入っている物を Hub へ送る。送れなくても中継は続ける */
async function reportHost(config: AgentConfig): Promise<void> {
  try {
    const report = await probeHost(defaultProbeDeps());
    await sendHostReport(config.hubUrl, config.host, config.token, report);
    console.error(`relay-agent: ホスト情報の報告 ${report.labels.join(" ")}`);
  } catch (err) {
    console.error(
      `relay-agent: ホスト情報の送信に失敗: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** 1回分の接続。WebSocket が閉じたら解決する */
function connectOnce(config: AgentConfig, onOpen: () => void): Promise<void> {
  return new Promise((resolve) => {
    const ws = new WebSocket(hubToWsUrl(config.hubUrl, config.host), {
      headers: { Authorization: `Bearer ${config.token}` },
    });
    const agent = new RelayAgent({
      send: (frame) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(frame, { binary: true });
      },
      connectTcp: () => connectSshd(config.sshPort),
      revive: async () => {
        const result = await reviveConductor(defaultReviveDeps());
        console.error(
          `relay-agent: 起こし直し ${result.ok ? "済み" : "失敗"}: ${result.lines.join(" / ")}`,
        );
        return result;
      },
      stop: async () => {
        const result = await stopConductor(defaultReviveDeps());
        console.error(
          `relay-agent: 終了 ${result.ok ? "済み" : "失敗"}: ${result.lines.join(" / ")}`,
        );
        return result;
      },
    });
    const ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, PING_INTERVAL_MS);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearInterval(ping);
      agent.closeAll();
      resolve();
    };
    ws.on("open", () => {
      onOpen();
      console.error(`relay-agent: connected for host ${config.host}`);
      void reportHost(config);
    });
    ws.on("message", (data: Buffer) => {
      agent.handleFrame(new Uint8Array(data));
    });
    ws.on("close", finish);
    ws.on("error", (err: Error) => {
      console.error(`relay-agent: ${err.message}`);
      finish();
    });
  });
}

export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const startedAt = Date.now();
  const config = await resolveAgentConfigAsync(env, {
    sleep,
    now: () => Date.now(),
    log: (message) => console.error(message),
  });
  let attempt = 0;
  let firstOpen = true;
  for (;;) {
    await connectOnce(config, () => {
      attempt = 0;
      if (firstOpen) {
        firstOpen = false;
        // FIX-28: 起動から接続までの時間をログに出す
        console.error(
          `relay-agent: 起動から ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒で接続しました`,
        );
      }
    });
    const wait = nextBackoffMs(attempt++);
    console.error(`relay-agent: disconnected; reconnect in ${wait}ms`);
    await sleep(wait);
  }
}

const entryUrl = process.argv[1] ? `file://${realpathSync(process.argv[1])}` : "";
if (import.meta.url === entryUrl) {
  run().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
