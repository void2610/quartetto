#!/usr/bin/env node
// qt-relay (6.13, RL-03)。Conductor のコンテナで ssh の ProxyCommand として使う。
// 使い方: qt-relay connect <host>
// 環境変数: QT_HUB_URL (必須)、QT_HUB_TOKEN (無ければ HUB_TOKEN)
// 標準出力は SSH のバイト列そのものなので、診断は全て標準エラーへ書く。
import { realpathSync } from "node:fs";
import { runRelaySession } from "./session.js";

export const EXIT = { ok: 0, failure: 1, usage: 2 } as const;

export class UsageError extends Error {}

export function parseArgs(argv: string[]): { host: string } {
  const [command, host, ...rest] = argv;
  if (command !== "connect" || !host || rest.length > 0) {
    throw new UsageError("usage: qt-relay connect <host>");
  }
  return { host };
}

export function resolveConfig(env: NodeJS.ProcessEnv): { hubUrl: string; token: string } {
  const hubUrl = env.QT_HUB_URL;
  if (!hubUrl) throw new UsageError("QT_HUB_URL が設定されていません");
  const token = env.QT_HUB_TOKEN ?? env.HUB_TOKEN;
  if (!token) throw new UsageError("QT_HUB_TOKEN (または HUB_TOKEN) が設定されていません");
  return { hubUrl, token };
}

/** FIX-29: 終了シグナル。ssh はセッション終了時に ProxyCommand をこれらで終わらせる */
export const TERMINATION_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/**
 * FIX-29: シグナルと標準出力の EPIPE を AbortController へつなぐ。
 * runRelaySession は abort を受けて /close を送ってから終わる。
 */
export function wireTermination(
  controller: AbortController,
  proc: NodeJS.EventEmitter = process,
  stdout: NodeJS.EventEmitter = process.stdout,
): void {
  for (const sig of TERMINATION_SIGNALS) {
    proc.on(sig, () => controller.abort());
  }
  stdout.on("error", (err: unknown) => {
    if ((err as NodeJS.ErrnoException | null)?.code === "EPIPE") controller.abort();
  });
}

async function main(): Promise<number> {
  let host: string;
  let config: { hubUrl: string; token: string };
  try {
    ({ host } = parseArgs(process.argv.slice(2)));
    config = resolveConfig(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return EXIT.usage;
  }
  const termination = new AbortController();
  wireTermination(termination);
  try {
    const result = await runRelaySession({
      fetchFn: fetch,
      hubUrl: config.hubUrl,
      token: config.token,
      host,
      input: process.stdin as AsyncIterable<Uint8Array>,
      output: {
        write: (chunk) => {
          process.stdout.write(chunk);
        },
      },
      signal: termination.signal,
    });
    // シグナルや EPIPE で終わった場合は異常終了として返す (中身は /close 済み)
    return result.terminated ? EXIT.failure : EXIT.ok;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return EXIT.failure;
  }
}

// シンボリックリンク経由の起動でも一致するよう、実パスで比べる
const entryUrl = process.argv[1] ? `file://${realpathSync(process.argv[1])}` : "";
if (import.meta.url === entryUrl) {
  main().then((code) => process.exit(code));
}
