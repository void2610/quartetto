import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configPath, writePrivate } from "./profile.js";

export const SERVICES = ["relay", "runner", "monitor", "conductor"] as const;
export type Service = (typeof SERVICES)[number];
export const NIX_JOBS = {
  relay: "org.nixos.quartetto-relay-agent",
  runner: "org.nixos.quartetto-runner",
  monitor: "org.nixos.quartetto-monitor",
  conductor: "org.nixos.quartetto-conductor",
} satisfies Record<Service, string>;

export function serviceName(env: NodeJS.ProcessEnv, service: Service) {
  // 鍵を更新しても同じジョブを停止できるよう、ファイルの場所だけを識別に使う
  const id = createHash("sha256")
    .update(resolve(configPath(env)))
    .digest("hex")
    .slice(0, 16);
  return `io.quartetto.${id}.${service}`;
}

export function serviceDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const home = env.HOME ?? homedir();
  if (platform === "darwin") return join(home, "Library/LaunchAgents");
  if (platform === "linux")
    return join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd/user");
  throw new Error("常駐設定には macOS または Linux が必要です");
}

export function readinessFile(env: NodeJS.ProcessEnv, service: Service) {
  return join(dirname(resolve(configPath(env))), "runtime", `${serviceName(env, service)}.pid`);
}

export function readyPid(file: string) {
  try {
    const pid = Number(readFileSync(file, "utf8"));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// 起動直後に処理が止まった場合や、再起動前の記録を稼働中と判定しない
export function signalReady(env: NodeJS.ProcessEnv, service: Service, ready: boolean) {
  if (env.QT_SERVICE_MANAGER !== "profile" || env.QT_SERVICE_NAME !== service) return;
  const file = readinessFile(env, service);
  if (!ready && readyPid(file) !== process.pid) return;
  writePrivate(file, `${ready ? process.pid : 0}\n`, true);
}
