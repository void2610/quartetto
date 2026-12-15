import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { profilePath } from "@quartetto/core/pure/connection";
import type { Caps, HubFetch, ProcessRun } from "../src/caps.js";
import { museControl } from "./muse.js";

const execute: ProcessRun = async ([command, ...args], opts = {}) => {
  if (!command) throw new Error("実行するコマンドがありません");
  const env = { ...process.env, ...opts.env };
  // 作業ディレクトリを移った後も、同名の API キーを別の環境から拾わない。
  const profile = profilePath(process.env);
  env.QT_CONNECTION_FILE = profile ? resolve(profile) : undefined;
  for (const name of [
    "QT_ADMIN_TOKEN_FILE",
    "CLOUDFLARE_API_TOKEN",
    "QT_PRIVATE_WORDS",
    "QT_REQUEST_TOKEN_FILE",
    "QT_HUB_TOKEN_FILE",
    "QT_RELAY_TOKEN_FILE",
    "RELAY_AGENT_TOKEN",
    "RELAY_AGENT_TOKENS",
    "QT_MUSE_KEY",
    "QT_MUSE_CONTROL_HOST",
    "QT_MUSE_SSH_HOST",
    "QT_RUNNER_TOKEN_FILE",
    "HUB_TOKEN",
    "QT_HUB_TOKEN",
    "START_REQUEST_TOKEN",
  ])
    delete env[name];
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        env,
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 30000,
        maxBuffer: 4194304,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number")
          return reject(new Error(`${command} を実行できません (${err.code ?? err.signal})`));
        resolve({
          exitCode: Number(err?.code ?? 0),
          stdout,
          stderr,
          isStdoutTruncated: false,
          isStderrTruncated: false,
        });
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(opts.stdin);
  });
};
function unavailable(): never {
  throw new Error("Runner には対話セッションがありません");
}
export function localCaps(
  fetch: HubFetch,
  host: string,
  tokenFile?: string,
  runtime: "runner" | "monitor" | "guard" = "runner",
): Caps {
  return {
    runtime,
    fetch,
    hubTokenFile: () => tokenFile ?? null,
    selfHost: async () => ({ relayHost: host, hostname: hostname() }),
    processRun: (argv, opts) => {
      if (runtime === "runner" && basename(argv[0] ?? "") === "ssh")
        throw new Error("Runner は自ホスト上の操作だけを実行できます");
      return execute(argv, opts);
    },
    museControl: runtime === "runner" ? museControl(host, execute) : undefined,
    fsRead: (path) => readFile(path, "utf8"),
    fsWrite: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    fsExists: (path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    toolCall: async () => ({ deny: "MCP なし" }),
    clockSleep: async (ms) => {
      await sleep(ms);
    },
    uiLog: unavailable,
    uiStatus: unavailable,
    uiToast: unavailable,
    vcsDetect: unavailable,
    clockEvery: unavailable,
    promptSubmit: unavailable,
    modelComplete: unavailable,
  };
}
