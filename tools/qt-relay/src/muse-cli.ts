// qt-muse-ssh: Muse の VM で使う。Hub から1ファイルで配り、環境変数 QT_MUSE_KEY の鍵だけで動く。
import { realpathSync } from "node:fs";
import {
  MuseUsageError,
  ensureMaster,
  masterAlive,
  musePaths,
  prepareHost,
  resolveMuseConfig,
  runSsh,
} from "./muse.js";
import { runRelaySession } from "./session.js";

const USAGE = [
  "usage:",
  "  qt-muse-ssh ssh <host> [command...]   証明書を用意して ssh で入る",
  "  qt-muse-ssh setup <host>              証明書と ~/.ssh/quartetto/config だけを用意する",
  "  qt-muse-ssh proxy [--hub <url>] <host> ssh の ProxyCommand (config が使う)",
].join("\n");

async function proxy(args: string[]): Promise<number> {
  const hubIndex = args.indexOf("--hub");
  const env = { ...process.env };
  if (hubIndex >= 0) {
    env.QT_HUB_URL = args[hubIndex + 1];
    args.splice(hubIndex, 2);
  }
  const [host] = args;
  if (!host) throw new MuseUsageError(USAGE);
  const config = resolveMuseConfig(env);
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(sig, () => controller.abort());
  }
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") controller.abort();
  });
  const result = await runRelaySession({
    fetchFn: fetch,
    hubUrl: config.hubUrl,
    token: config.key,
    host,
    input: process.stdin as AsyncIterable<Uint8Array>,
    output: { write: (chunk) => void process.stdout.write(chunk) },
    signal: controller.signal,
  });
  return result.terminated ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "proxy") return proxy(rest);
  const [host, ...remote] = rest;
  if ((command !== "ssh" && command !== "setup") || !host) throw new MuseUsageError(USAGE);
  const paths = musePaths();
  // 親の接続が生きていれば、証明書も config もそのまま使えるので Hub に問わない
  if (command === "ssh" && masterAlive(paths, host)) return runSsh(paths, host, remote);
  const self = process.argv[1] ? realpathSync(process.argv[1]) : "";
  await prepareHost(
    {
      fetchFn: fetch,
      paths,
      config: resolveMuseConfig(process.env),
      selfArgv: [process.execPath, self],
      log: (message) => console.error(message),
    },
    host,
  );
  if (command === "setup") {
    ensureMaster(paths, host);
    console.log(`ssh -F ${paths.configPath} ${host}`);
    return 0;
  }
  // 親を張れなくても、ControlMaster no の config で 1 本ずつつなげば動く
  ensureMaster(paths, host);
  return runSsh(paths, host, remote);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(err instanceof MuseUsageError ? 2 : 1);
  },
);
