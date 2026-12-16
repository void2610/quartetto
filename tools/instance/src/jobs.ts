import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { executableDirectories } from "@quartetto/connection/executable";
import { writePrivate } from "@quartetto/connection/profile";
import {
  NIX_JOBS,
  type Service,
  readinessFile,
  readyPid,
  serviceDir,
  serviceName,
} from "@quartetto/connection/service";
import { buildPlist, plistArgument } from "@quartetto/qt-gui-run/plist";
import { type Env, origin, paths, root } from "./config.js";

const entry = {
  relay: "tools/relay-agent/src/cli.ts",
  runner: "mods/conductor/runner/main.ts",
  monitor: "mods/conductor/monitor/main.ts",
  conductor: "tools/instance/src/session.ts",
} satisfies Record<Service, string>;

export function jobEnvironment(env: Env, host: string, distribution?: string) {
  const repo = distribution ? null : origin();
  const checkout: Record<string, string> = {};
  if (repo) {
    checkout.QT_WORKER_CHECKOUT = root;
    checkout.QT_WORKER_ORIGIN = `https://github.com/${repo}.git`;
  }
  const path = [
    distribution ?? join(root, "tools/instance/bin"),
    dirname(process.execPath),
    ...executableDirectories(env),
  ];
  return {
    ...checkout,
    PATH: [...new Set(path)].join(delimiter),
    QT_CONNECTION_FILE: paths(env).file,
    QT_RELAY_HOST: host,
    QT_SERVICE_MANAGER: "profile",
    ...(env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: resolve(env.XDG_CONFIG_HOME) } : {}),
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const percent = (value: string) => value.replaceAll("%", "%%");
const quote = (value: string) => JSON.stringify(percent(value));
const runnerHosts = ["QT_MUSE_CONTROL_HOST", "QT_MUSE_SSH_HOST"] as const;

export function runsClient(text: string, mac: boolean, script: string) {
  const lines = text.split("\n");
  if (mac) return lines.includes(plistArgument(script));
  const command = lines.find((line) => line.startsWith("ExecStart=:"));
  return command?.includes(` ${quote(script)}`) ?? false;
}

function unit(
  service: Service,
  args: string[],
  variables: Record<string, string>,
  workdir: string,
) {
  return `[Unit]
Description=Quartetto ${service}

[Service]
Type=exec
WorkingDirectory=${percent(workdir)}
${Object.entries(variables)
  .map(([key, val]) => `Environment=${quote(`${key}=${val}`)}`)
  .join("\n")}
ExecStart=:${args.map(quote).join(" ")}
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function job(
  env: Env,
  platform: NodeJS.Platform,
  service: Service,
  host: string,
  distribution?: string,
) {
  const workdir = distribution ?? root;
  const label = serviceName(env, service);
  const mac = platform === "darwin";
  const folder = serviceDir(env, platform);
  const file = join(folder, label + (mac ? ".plist" : ".service"));
  const logDir = join(paths(env).dir, "logs");
  const log = join(logDir, `${service}.log`);
  const variables = {
    ...jobEnvironment(env, host, distribution),
    QT_SERVICE_NAME: service,
    ...(distribution && env.QT_CLIENT_VERSION ? { QT_CLIENT_VERSION: env.QT_CLIENT_VERSION } : {}),
    ...(service === "runner"
      ? Object.fromEntries(runnerHosts.flatMap((key) => (env[key] ? [[key, env[key]]] : [])))
      : {}),
  };
  const args = distribution
    ? [process.execPath, join(distribution, `${service}.mjs`)]
    : [process.execPath, "--import", "tsx", join(root, entry[service])];
  if (service === "runner" && (distribution || env.QT_RUNNER_MANAGED === "1"))
    args.push("--managed");
  if ([...Object.values(variables), ...args, log, file].some((value) => /[\0\r\n]/.test(value)))
    throw new Error("常駐設定のパスに改行を含められません");
  const body = mac
    ? buildPlist({
        label,
        programArguments: args,
        env: variables,
        workdir,
        stdoutPath: log,
        stderrPath: log,
        runAtLoad: true,
        restartOnFailure: true,
      })
    : unit(service, args, variables, workdir);
  // 利用者が編集した定義は、停止や再登録で上書きしない
  const mark = `quartetto ${label} ${digest(body)}`;
  const text = body + (mac ? `\n<!-- ${mark} -->\n` : `\n# ${mark}\n`);
  const nix =
    mac && env.HOME && paths(env).file === join(env.HOME, ".config/quartetto/connection.json")
      ? join(folder, `${NIX_JOBS[service]}.plist`)
      : null;
  return {
    service,
    label,
    mac,
    file,
    logDir,
    log,
    text,
    nix,
    readyFile: readinessFile(env, service),
  };
}

export type Job = ReturnType<typeof job>;
function installedText(j: Job) {
  const stat = lstatSync(j.file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isFile() && stat.uid === process.getuid?.()) {
    const value = readFileSync(j.file, "utf8");
    const split = value.lastIndexOf("\n", value.length - 2);
    const mark = `quartetto ${j.label} ${digest(value.slice(0, split))}`;
    const expected = j.mac ? `<!-- ${mark} -->` : `# ${mark}`;
    if (split >= 0 && value.slice(split + 1) === `${expected}\n`) return value;
  }
  throw new Error(`手動で管理されている設定は変更できません。${j.file} を確認してください`);
}

export function installed(j: Job) {
  return installedText(j) !== null;
}

export function clientJob(
  env: Env,
  platform: NodeJS.Platform,
  role: "relay" | "runner",
  host: string,
  dir: string,
) {
  const def = job(env, platform, role, host, dir);
  const current = installedText(def);
  if (current && !runsClient(current, def.mac, join(dir, `${role}.mjs`)))
    throw new Error(`${role} は別の場所から起動されています`);
  // 操作先を変えるときに前の SSH 接続先を混ぜないよう、2つの値をまとめて扱う。
  if (!current || role !== "runner" || runnerHosts.some((key) => env[key] !== undefined))
    return { def, current };
  const saved: Env = {};
  for (const key of runnerHosts) {
    const field = def.mac
      ? `^    <key>${key}</key><string>([a-zA-Z0-9.-]+)</string>$`
      : `^Environment="${key}=([a-zA-Z0-9.-]+)"$`;
    const value = current.match(new RegExp(field, "m"))?.[1];
    if (value) saved[key] = value;
  }
  const next = saved.QT_MUSE_CONTROL_HOST
    ? job({ ...env, ...saved }, platform, role, host, dir)
    : def;
  return { def: next, current };
}

type Result = { ok: boolean; output: string };
export type Execute = (cmd: string, args: string[]) => Result;
const execute: Execute = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30000 });
  if (r.error) throw new Error(`${cmd} を実行できません`);
  return { ok: r.status === 0, output: r.stdout };
};

export function controller(j: Job, run: Execute = execute) {
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/${j.label}`;
  const name = `${j.label}.service`;
  const call = (...args: string[]) =>
    j.mac ? run("/bin/launchctl", args) : run("systemctl", ["--user", ...args]);
  const must = (...args: string[]) => {
    if (!call(...args).ok)
      throw new Error(
        `${j.service} の ${args[0]} に失敗しました。${j.mac ? j.log : `journalctl --user -u ${name}`} を確認してください`,
      );
  };
  const state = () => {
    const r = j.mac ? call("print", target) : call("show", "--property=MainPID", "--value", name);
    const pid = Number(j.mac ? r.output.match(/^\s*pid = (\d+)/m)?.[1] : r.output.trim());
    const active = r.ok && Number.isSafeInteger(pid) && pid > 0;
    return {
      loaded: j.mac ? r.ok : active,
      active,
      ready: active && readyPid(j.readyFile) === pid,
    };
  };
  function inspect() {
    const registered = installed(j);
    const { loaded, active, ready } = state();
    if (!registered && loaded) throw new Error(`同名のジョブ ${j.label} が別の設定で動いています`);
    return {
      registered,
      ready,
      loaded,
      active,
      external: !!(j.nix && lstatSync(j.nix, { throwIfNoEntry: false })),
    };
  }
  return {
    inspect,
    start() {
      const { registered, loaded, active, external } = inspect();
      if (external) throw new Error(`${j.service} は Nix で管理されています`);
      if (registered && j.text !== readFileSync(j.file, "utf8"))
        throw new Error(
          `${j.service} の起動設定が異なります。quartetto stop ${j.service} の後に起動してください`,
        );
      if (active) return "起動済み";
      if (j.mac) mkdirSync(j.logDir, { recursive: true, mode: 0o700 });
      if (!registered) writePrivate(j.file, j.text);
      if (j.mac) {
        if (loaded) must("kickstart", target);
        else must("bootstrap", domain, j.file);
      } else {
        must("daemon-reload");
        must("enable", "--now", name);
      }
      return "起動しました";
    },
    async stop() {
      const { registered, loaded } = inspect();
      if (!registered) return "未登録";
      if (j.mac) {
        if (loaded) {
          must("bootout", target);
          // launchctl はジョブを取り除く前に bootout から戻るため、同名の再登録を待たせる。
          const deadline = Date.now() + 30_000;
          while (state().loaded) {
            if (Date.now() >= deadline)
              throw new Error(
                `${j.service} の終了を確認できません。時間を置いて再度お試しください`,
              );
            await delay(100);
          }
        }
      } else must("disable", "--now", name);
      unlinkSync(j.file);
      if (!j.mac) must("daemon-reload");
      return "自動起動を解除しました";
    },
  };
}
